// SPDX-License-Identifier: MIT
// restrace: a guest resource sampler (static, aarch64 musl; tools/restrace/build.sh). Every <ms> of guest time it reads
// /proc/meminfo, /proc/vmstat, /proc/stat, /proc/pressure/*, /proc/diskstats and /proc/<pid>/stat, and writes one
// line to /dev/console: "\x1eRS " + JSON + "\n". The host (src/restrace.ts) takes those lines out of the console
// stream, stamps each with its own arrival clock and host-side counters. Counters are deltas since the previous
// sample (the first sample's deltas are 0); memory is kB; CPU is USER_HZ ticks; PSI totals are microseconds.
//   restrace [interval_ms=1000] [topN=6] [out=/dev/console]
//   restrace hog <MiB> <hold_s>   (a known memory load, see hog())
// SIGTERM/SIGINT: one last sample, then exit. "self" is this process's own CPU (µs, cumulative).
#include <dirent.h>
#include <stdarg.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

static char buf[65536];
static char out[16384];
static int olen;
static volatile sig_atomic_t stop;

static void on_sig(int s) { (void)s; stop = 1; }

static void put(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void put(const char *fmt, ...) {
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(out + olen, sizeof out - olen, fmt, ap);
	va_end(ap);
	if (n > 0) olen += n;
	if (olen > (int)sizeof out - 1) olen = sizeof out - 1;
}

static int slurp(const char *path) {
	int fd = open(path, O_RDONLY);
	if (fd < 0) return -1;
	int n = 0, r;
	while (n < (int)sizeof buf - 1 && (r = read(fd, buf + n, sizeof buf - 1 - n)) > 0) n += r;
	close(fd);
	buf[n] = 0;
	return n;
}

static const char *MEM[] = {"MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "AnonPages", "Mapped", "Shmem", "SwapTotal", "SwapFree", "Zswap", "Zswapped", "Dirty", "Writeback", "Slab", "KernelStack", "PageTables", "SwapCached", 0};
static const char *VM[] = {"pgfault", "pgmajfault", "pswpin", "pswpout", "zswpin", "zswpout", "zswpwb", "pgpgin", "pgpgout", "pgscan_kswapd", "pgscan_direct", "pgsteal_kswapd", "pgsteal_direct", "oom_kill", "workingset_refault_file", "workingset_refault_anon", 0};
#define NVM 16
static unsigned long long vprev[NVM];
static unsigned long long cprev[8];
static unsigned long long pprev[3][2];
#define NDISK 8
static char dname[NDISK][16];
static unsigned long long dprev[NDISK][4];
static int ndisk;
#define NPROC 512
struct proc { int pid; unsigned long long cpu; };
static struct proc pp[NPROC], pc[NPROC];
static int npp, npc;
static int first = 1;

static void meminfo(void) {
	if (slurp("/proc/meminfo") < 0) return;
	put(",\"mem\":{");
	int k = 0;
	for (char *l = buf; *l;) {
		char *e = strchr(l, '\n');
		if (e) *e = 0;
		char *c = strchr(l, ':');
		if (c) {
			*c = 0;
			for (int i = 0; MEM[i]; i++)
				if (!strcmp(l, MEM[i])) { put("%s\"%s\":%llu", k++ ? "," : "", l, strtoull(c + 1, 0, 10)); break; }
		}
		if (!e) break;
		l = e + 1;
	}
	put("}");
}

static void vmstat(void) {
	if (slurp("/proc/vmstat") < 0) return;
	unsigned long long cur[NVM] = {0};
	for (char *l = buf; *l;) {
		char *e = strchr(l, '\n');
		if (e) *e = 0;
		char *sp = strchr(l, ' ');
		if (sp) {
			*sp = 0;
			for (int i = 0; VM[i]; i++)
				if (!strcmp(l, VM[i])) { cur[i] = strtoull(sp + 1, 0, 10); break; }
		}
		if (!e) break;
		l = e + 1;
	}
	put(",\"vm\":{");
	for (int i = 0; VM[i]; i++) { put("%s\"%s\":%llu", i ? "," : "", VM[i], first ? 0 : cur[i] - vprev[i]); vprev[i] = cur[i]; }
	put("}");
}

static void cpustat(void) {
	if (slurp("/proc/stat") < 0) return;
	unsigned long long c[8] = {0};
	sscanf(buf, "cpu %llu %llu %llu %llu %llu %llu %llu %llu", &c[0], &c[1], &c[2], &c[3], &c[4], &c[5], &c[6], &c[7]);
	static const char *N[] = {"user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"};
	put(",\"cpu\":{");
	for (int i = 0; i < 8; i++) { put("%s\"%s\":%llu", i ? "," : "", N[i], first ? 0 : c[i] - cprev[i]); cprev[i] = c[i]; }
	put("}");
}

static void psi(void) {
	static const char *F[] = {"/proc/pressure/cpu", "/proc/pressure/memory", "/proc/pressure/io"};
	static const char *N[] = {"cpu", "memory", "io"};
	int any = 0;
	for (int i = 0; i < 3; i++) {
		if (slurp(F[i]) < 0) continue;
		unsigned long long some = 0, full = 0;
		char *s = strstr(buf, "some"), *f = strstr(buf, "full");
		char *t;
		if (s && (t = strstr(s, "total="))) some = strtoull(t + 6, 0, 10);
		if (f && (t = strstr(f, "total="))) full = strtoull(t + 6, 0, 10);
		put("%s\"%s\":[%llu,%llu]", any++ ? "," : ",\"psi\":{", N[i], first ? 0 : some - pprev[i][0], first ? 0 : full - pprev[i][1]);
		pprev[i][0] = some, pprev[i][1] = full;
	}
	if (any) put("}");
}

// A whole disk (wda, wdb, vda, ...): letters only, not loop/ram/zram (partitions and those carry digits or prefixes).
static int whole_disk(const char *n) {
	if (!strncmp(n, "loop", 4) || !strncmp(n, "ram", 3) || !strncmp(n, "zram", 4)) return 0;
	for (; *n; n++) if (*n < 'a' || *n > 'z') return 0;
	return 1;
}

static void disks(void) {
	if (slurp("/proc/diskstats") < 0) return;
	put(",\"disk\":{");
	int k = 0;
	for (char *l = buf; *l;) {
		char *e = strchr(l, '\n');
		if (e) *e = 0;
		unsigned maj, min;
		char name[32];
		unsigned long long rio, rmerge, rsec, rms, wio, wmerge, wsec;
		if (sscanf(l, "%u %u %31s %llu %llu %llu %llu %llu %llu %llu", &maj, &min, name, &rio, &rmerge, &rsec, &rms, &wio, &wmerge, &wsec) == 10 && whole_disk(name)) {
			int i;
			for (i = 0; i < ndisk && strcmp(dname[i], name); i++);
			if (i == ndisk && ndisk < NDISK) { strcpy(dname[ndisk], name); ndisk++; }
			if (i < NDISK) {
				unsigned long long cur[4] = {rio, rsec, wio, wsec};
				// [read ios, read sectors (512 B), write ios, write sectors]
				put("%s\"%s\":[%llu,%llu,%llu,%llu]", k++ ? "," : "", name, first ? 0 : cur[0] - dprev[i][0], first ? 0 : cur[1] - dprev[i][1], first ? 0 : cur[2] - dprev[i][2], first ? 0 : cur[3] - dprev[i][3]);
				memcpy(dprev[i], cur, sizeof cur);
			}
		}
		if (!e) break;
		l = e + 1;
	}
	put("}");
}

struct top { int pid; unsigned long long rss, dcpu; char comm[20]; };

static void procs(int topn) {
	DIR *d = opendir("/proc");
	if (!d) return;
	struct top t[64];
	int nt = 0, nprocs = 0;
	npc = 0;
	struct dirent *de;
	char path[64];
	while ((de = readdir(d))) {
		if (de->d_name[0] < '1' || de->d_name[0] > '9') continue;
		snprintf(path, sizeof path, "/proc/%s/stat", de->d_name);
		if (slurp(path) <= 0) continue;
		nprocs++;
		char *lp = strchr(buf, '('), *rp = strrchr(buf, ')');
		if (!lp || !rp) continue;
		struct top x = {0};
		x.pid = atoi(buf);
		int cl = rp - lp - 1;
		if (cl > 19) cl = 19;
		memcpy(x.comm, lp + 1, cl);
		for (int i = 0; i < cl; i++) if (x.comm[i] == '"' || x.comm[i] == '\\' || x.comm[i] < 32) x.comm[i] = '_';
		// fields after ')': state(3) ... utime(14) stime(15) ... rss(24)
		char *p = rp + 2;
		unsigned long long f[24] = {0};
		int fi = 3;
		while (*p && fi <= 24) {
			while (*p == ' ') p++;
			if (fi >= 4) f[fi - 1] = strtoull(p, 0, 10);
			while (*p && *p != ' ') p++;
			fi++;
		}
		unsigned long long cpu = f[13] + f[14];
		x.rss = f[23] * 4;
		unsigned long long prev = cpu;
		for (int i = 0; i < npp; i++) if (pp[i].pid == x.pid) { prev = pp[i].cpu; break; }
		if (first) prev = cpu;
		x.dcpu = cpu - prev;
		if (npc < NPROC) pc[npc].pid = x.pid, pc[npc].cpu = cpu, npc++;
		if (x.rss == 0 && x.dcpu == 0) continue;
		if (nt < 64) t[nt++] = x;
		else {
			int mi = 0;
			for (int i = 1; i < nt; i++) if (t[i].rss < t[mi].rss) mi = i;
			if (x.rss > t[mi].rss) t[mi] = x;
		}
	}
	closedir(d);
	memcpy(pp, pc, sizeof(struct proc) * npc);
	npp = npc;
	// top N by RSS, plus any other process with CPU this interval up to N more
	char used[64] = {0};
	put(",\"nproc\":%d,\"top\":[", nprocs);
	int k = 0;
	for (int r = 0; r < topn && r < nt; r++) {
		int bi = -1;
		for (int i = 0; i < nt; i++) if (!used[i] && (bi < 0 || t[i].rss > t[bi].rss)) bi = i;
		if (bi < 0) break;
		used[bi] = 1;
		put("%s[%d,\"%s\",%llu,%llu]", k++ ? "," : "", t[bi].pid, t[bi].comm, t[bi].rss, t[bi].dcpu);
	}
	for (int r = 0; r < topn; r++) {
		int bi = -1;
		for (int i = 0; i < nt; i++) if (!used[i] && t[i].dcpu > 0 && (bi < 0 || t[i].dcpu > t[bi].dcpu)) bi = i;
		if (bi < 0) break;
		used[bi] = 1;
		put("%s[%d,\"%s\",%llu,%llu]", k++ ? "," : "", t[bi].pid, t[bi].comm, t[bi].rss, t[bi].dcpu);
	}
	put("]");
}

// restrace hog <MiB> <hold_s>: allocate MiB, fill it with xorshift output (incompressible, so zswap cannot hide it),
// hold it for hold_s seconds, exit. A memory load of known size for the sampler's own verification (e2e "restrace").
static int hog(long mib, long hold) {
	size_t n = (size_t)mib << 20;
	unsigned long long *p = malloc(n), x = 88172645463325252ULL;
	if (!p) return 2;
	for (size_t i = 0; i < n / 8; i++) { x ^= x << 13; x ^= x >> 7; x ^= x << 17; p[i] = x; }
	sleep(hold);
	unsigned long long s = 0;
	for (size_t i = 0; i < n / 8; i += 512) s += p[i];
	return s == 1 ? 3 : 0; // uses the data, so the fill is not optimized away
}

int main(int argc, char **argv) {
	if (argc > 1 && !strcmp(argv[1], "hog")) return hog(argc > 2 ? atol(argv[2]) : 150, argc > 3 ? atol(argv[3]) : 3);
	long ms = argc > 1 ? atol(argv[1]) : 1000;
	int topn = argc > 2 ? atoi(argv[2]) : 6;
	const char *dst = argc > 3 ? argv[3] : "/dev/console";
	if (ms < 50) ms = 50;
	int fd = open(dst, O_WRONLY | O_NOCTTY | O_APPEND | O_CREAT, 0644);
	if (fd < 0) return 1;
	signal(SIGTERM, on_sig);
	signal(SIGINT, on_sig);
	signal(SIGHUP, SIG_IGN);
	unsigned long seq = 0;
	for (;;) {
		struct timespec ts;
		clock_gettime(CLOCK_MONOTONIC, &ts);
		struct rusage ru;
		getrusage(RUSAGE_SELF, &ru);
		olen = 0;
		put("\x1eRS {\"seq\":%lu,\"gt\":%lld,\"self\":%lld", seq++, (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000,
			(long long)(ru.ru_utime.tv_sec + ru.ru_stime.tv_sec) * 1000000 + ru.ru_utime.tv_usec + ru.ru_stime.tv_usec);
		if (stop) put(",\"last\":1");
		meminfo();
		vmstat();
		cpustat();
		psi();
		disks();
		procs(topn);
		put("}\n");
		write(fd, out, olen);
		first = 0;
		if (stop) return 0;
		struct timespec t1;
		clock_gettime(CLOCK_MONOTONIC, &t1);
		long el = (t1.tv_sec - ts.tv_sec) * 1000 + (t1.tv_nsec - ts.tv_nsec) / 1000000;
		long w = ms - el;
		if (w < 10) w = 10;
		struct timespec sl = {w / 1000, (w % 1000) * 1000000};
		nanosleep(&sl, 0);
	}
}
