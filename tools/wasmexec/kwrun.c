// SPDX-License-Identifier: MIT
// kwrun: run a WebAssembly (WASI preview1) program on the HOST as compiled code, with this guest process as its
// syscall proxy. `kwrun prog.wasm args...` (or `./prog.wasm args...` through binfmt_misc) sends the module's sha256 and
// size (not its bytes), argv and environ to the host over AF_VSOCK port 5556 (src/wasmexec.ts); a host that has no
// object for that hash pulls the module once, in 1 MiB OP_PREADs on the module's fd, into R2. Then kwrun executes the host's file/process requests
// as real Linux syscalls in this process, so fds 0/1/2, pipes, redirection, cwd and exit codes are the shell's.
// WASI fd n == this process's fd n: fds 3 and 4 are the preopens "/" and ".".
//
// Wire (little endian). guest->host HELLO: [u32 len][u32 op=20][u32 argc][u32 envc][u32 module fd][u64 size][32 B sha256][argv\0..][env\0..]
// host->guest request: [u32 len][u32 op][body] (len counts op + body); guest->host reply: [u32 len][i32 ret][payload] (ret < 0: -errno).
// Static aarch64 musl: zig cc -target aarch64-linux-musl -O2 kwrun.c -o kwrun
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <sys/syscall.h>
#include <sys/xattr.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define PORT 5556
enum { OP_HELLO_REF = 20, OP_EXIT = 1, OP_WRITEV = 2, OP_READ = 3, OP_PREAD = 4, OP_PWRITE = 5, OP_OPENAT = 6, OP_CLOSE = 7,
	OP_SEEK = 8, OP_FSTAT = 9, OP_FSTATAT = 10, OP_GETDENTS = 11, OP_MKDIRAT = 12, OP_UNLINKAT = 13, OP_RENAMEAT = 14,
	OP_GETFL = 15, OP_READLINKAT = 16, OP_FTRUNCATE = 17, OP_FSYNC = 18, OP_BATCH = 19, OP_CHMOD = 20, OP_UTIMENS = 21, OP_DUP = 22, OP_SYMLINKAT = 23, OP_LINKAT = 24, OP_UMASK = 25 };

static int sock;
// KWT=1: guest-clock stamps (CLOCK_BOOTTIME, the clock of /proc/uptime, s) printed to stderr at exit:
// start, sha (module hash known), conn (vsock connected), hello (sent), first (first host frame), exit (OP_EXIT), frames.
static int kwt; static double T[6]; static unsigned long frames;
static double now_s(void) { struct timespec t; clock_gettime(CLOCK_BOOTTIME, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static void kwt_out(void) { if (kwt) dprintf(2, "kwrun-t start=%.4f sha=%.4f conn=%.4f hello=%.4f first=%.4f exit=%.4f frames=%lu\n", T[0], T[1], T[2], T[3], T[4], now_s(), frames); }
static uint8_t *out; static size_t outcap;

static void die(const char *m) { dprintf(2, "kwrun: %s: %s\n", m, strerror(errno)); _exit(127); }
static void readn(void *p, size_t n) {
	uint8_t *b = p;
	while (n) { ssize_t r = read(sock, b, n); if (r < 0 && errno == EINTR) continue; if (r <= 0) { dprintf(2, "kwrun: host closed\n"); _exit(126); } b += r; n -= r; }
}
static void writen(int fd, const void *p, size_t n) {
	const uint8_t *b = p;
	while (n) { ssize_t r = write(fd, b, n); if (r < 0 && errno == EINTR) continue; if (r <= 0) die("write"); b += r; n -= r; }
}
static uint32_t u32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static uint64_t u64(const uint8_t *p) { uint64_t v; memcpy(&v, p, 8); return v; }
static void put32(uint8_t *p, uint32_t v) { memcpy(p, &v, 4); }
static void put64(uint8_t *p, uint64_t v) { memcpy(p, &v, 8); }
static uint8_t *room(size_t n) { if (n + 8 > outcap) { outcap = n + 8 + (1 << 16); out = realloc(out, outcap); if (!out) die("oom"); } return out + 8; }

// stat payload, 64 B: dev ino (u64) mode uid nlink gid (u32) size atim mtim ctim (u64, ns times)
static void statout(uint8_t *p, const struct stat *s) {
	put64(p, s->st_dev); put64(p + 8, s->st_ino); put32(p + 16, s->st_mode); put32(p + 20, s->st_uid); put32(p + 24, s->st_nlink); put32(p + 28, s->st_gid); put64(p + 32, s->st_size);
	put64(p + 40, s->st_atim.tv_sec * 1000000000ull + s->st_atim.tv_nsec); put64(p + 48, s->st_mtim.tv_sec * 1000000000ull + s->st_mtim.tv_nsec);
	put64(p + 56, s->st_ctim.tv_sec * 1000000000ull + s->st_ctim.tv_nsec);
}
static inline int64_t R(int64_t x) { return x < 0 ? -errno : x; } // a function: the argument is evaluated once
#define WHOLE_MAX (256 << 10)

// One request -> one reply in out[8..]; returns ret, *plen = payload length.
static int64_t one(uint32_t op, uint8_t *b, uint32_t len, size_t *plen, size_t at) {
	*plen = 0;
	switch (op) {
	case OP_EXIT: kwt_out(); _exit((int)u32(b));
	case OP_WRITEV: { // repeated [u32 fd][u32 n][bytes]: every write is complete or the first error is returned
		for (uint32_t o = 0; o + 8 <= len;) { int fd = u32(b + o); uint32_t n = u32(b + o + 4); const uint8_t *d = b + o + 8;
			while (n) { ssize_t r = write(fd, d, n); if (r < 0 && errno == EINTR) continue; if (r < 0) return -errno; d += r; n -= r; }
			o += 8 + u32(b + o + 4); }
		return 0; }
	case OP_READ: { uint32_t n = u32(b + 4); uint8_t *p = room(at + n) + at; ssize_t r = read(u32(b), p, n); if (r > 0) *plen = r; return R(r); }
	case OP_PREAD: { uint32_t n = u32(b + 4); uint8_t *p = room(at + n) + at; ssize_t r = pread(u32(b), p, n, u64(b + 8)); if (r > 0) *plen = r; return R(r); }
	case OP_PWRITE: { ssize_t r = pwrite(u32(b), b + 16, len - 16, u64(b + 8)); return R(r); }
	case OP_OPENAT: { // [dirfd][oflags wasi][fdflags wasi][rw: 1 read 2 write][lookup: 1 follow][mode] path; reply fd, payload stat [+ whole file]
		uint32_t of = u32(b + 4), ff = u32(b + 8), rw = u32(b + 12), lk = u32(b + 16);
		int fl = O_CLOEXEC | ((rw & 3) == 3 ? O_RDWR : (rw & 2) ? O_WRONLY : O_RDONLY);
		if (of & 1) fl |= O_CREAT; if (of & 2) fl |= O_DIRECTORY; if (of & 4) fl |= O_EXCL; if (of & 8) fl |= O_TRUNC;
		if (ff & 1) fl |= O_APPEND; if (ff & 4) fl |= O_NONBLOCK; if (ff & 16) fl |= O_SYNC; if (!(lk & 1)) fl |= O_NOFOLLOW;
		b[len - 1] = 0;
		int fd = openat(u32(b), (char *)b + 24, fl, u32(b + 20));
		if (fd < 0) return -errno;
		if (fd < 5) { int nf = fcntl(fd, F_DUPFD_CLOEXEC, 5); close(fd); fd = nf; }
		struct stat s; uint8_t *p = room(at + 64) + at;
		if (fstat(fd, &s) < 0) { memset(p, 0, 64); *plen = 64; return fd; }
		statout(p, &s); *plen = 64;
		if (S_ISREG(s.st_mode) && (rw & 3) == 1 && s.st_size <= WHOLE_MAX) { // small read-only file: send it whole
			p = room(at + 64 + s.st_size) + at; size_t got = 0;
			while (got < (size_t)s.st_size) { ssize_t r = pread(fd, p + 64 + got, s.st_size - got, got); if (r <= 0) break; got += r; }
			if (got == (size_t)s.st_size) *plen = 64 + got;
		}
		return fd; }
	case OP_CLOSE: return R(close(u32(b)));
	case OP_SEEK: { off_t r = lseek(u32(b), (int64_t)u64(b + 8), u32(b + 4)); if (r < 0) return -errno; put64(room(at + 8) + at, r); *plen = 8; return 0; }
	case OP_FSTAT: { struct stat s; if (fstat(u32(b), &s) < 0) return -errno; statout(room(at + 64) + at, &s); *plen = 64; return 0; }
	case OP_FSTATAT: { struct stat s; b[len - 1] = 0; if (fstatat(u32(b), (char *)b + 8, &s, (u32(b + 4) & 1) ? 0 : AT_SYMLINK_NOFOLLOW) < 0) return -errno;
		statout(room(at + 64) + at, &s); *plen = 64; return 0; }
	case OP_GETDENTS: { // whole directory: repeated [u64 ino][u8 type][u8 pad][u16 namelen][name]
		int fd = u32(b); if (lseek(fd, 0, SEEK_SET) < 0) return -errno;
		char tmp[16384]; size_t n = 0;
		for (;;) { long r = syscall(SYS_getdents64, fd, tmp, sizeof tmp); if (r < 0) return -errno; if (r == 0) break;
			for (long o = 0; o < r;) { struct dirent *d = (void *)(tmp + o); size_t nl = strlen(d->d_name);
				uint8_t *p = room(at + n + 12 + nl) + at + n; put64(p, d->d_ino); p[8] = d->d_type; p[9] = 0; p[10] = nl; p[11] = nl >> 8; memcpy(p + 12, d->d_name, nl);
				n += 12 + nl; o += d->d_reclen; } }
		*plen = n; return 0; }
	case OP_MKDIRAT: b[len - 1] = 0; return R(mkdirat(u32(b), (char *)b + 8, u32(b + 4))); // [dirfd][mode] path
	case OP_UNLINKAT: b[len - 1] = 0; return R(unlinkat(u32(b), (char *)b + 8, u32(b + 4) ? AT_REMOVEDIR : 0));
	case OP_RENAMEAT: { b[len - 1] = 0; char *a = (char *)b + 8; return R(renameat(u32(b), a, u32(b + 4), a + strlen(a) + 1)); }
	case OP_GETFL: { int r = fcntl(u32(b), F_GETFL); if (r < 0) return -errno; struct stat s; if (fstat(u32(b), &s) < 0) return -errno;
		statout(room(at + 64) + at, &s); *plen = 64; return r; }
	case OP_READLINKAT: { b[len - 1] = 0; uint8_t *p = room(at + 4096) + at; ssize_t r = readlinkat(u32(b), (char *)b + 4, (char *)p, 4096); if (r > 0) *plen = r; return R(r); }
	case OP_FTRUNCATE: return R(ftruncate(u32(b), u64(b + 8)));
	case OP_FSYNC: return R(fsync(u32(b)));
	case OP_CHMOD: // [fd][mode] path: an empty path is fchmod(fd), otherwise the path is absolute
		b[len - 1] = 0; return R(b[8] ? fchmodat(AT_FDCWD, (char *)b + 8, u32(b + 4), 0) : fchmod(u32(b), u32(b + 4)));
	case OP_UTIMENS: { // [dirfd][lookup: 1 follow][fst flags wasi: 1 atim 2 atim now 4 mtim 8 mtim now][pad][u64 atim ns][u64 mtim ns] path; empty path: the fd
		uint32_t fl = u32(b + 8); uint64_t a = u64(b + 16), m = u64(b + 24); struct timespec ts[2];
		ts[0].tv_sec = a / 1000000000ull; ts[0].tv_nsec = fl & 2 ? UTIME_NOW : fl & 1 ? (long)(a % 1000000000ull) : UTIME_OMIT;
		ts[1].tv_sec = m / 1000000000ull; ts[1].tv_nsec = fl & 8 ? UTIME_NOW : fl & 4 ? (long)(m % 1000000000ull) : UTIME_OMIT;
		b[len - 1] = 0;
		return R(b[32] ? utimensat(u32(b), (char *)b + 32, ts, (u32(b + 4) & 1) ? 0 : AT_SYMLINK_NOFOLLOW) : futimens(u32(b), ts)); }
	case OP_SYMLINKAT: { b[len - 1] = 0; char *t = (char *)b + 4; return R(symlinkat(t, u32(b), t + strlen(t) + 1)); } // [dirfd] target\0 linkpath
	case OP_LINKAT: { b[len - 1] = 0; char *a = (char *)b + 12; return R(linkat(u32(b), a, u32(b + 4), a + strlen(a) + 1, (u32(b + 8) & 1) ? AT_SYMLINK_FOLLOW : 0)); } // [olddirfd][newdirfd][lookup] old\0 new
	case OP_UMASK: return umask(u32(b));
	case OP_DUP: { // [old][new]: dup2, or with new = -1 the lowest free fd >= 5; fds 3, 4 and the host socket are kwrun's
		int o = u32(b), n = (int)u32(b + 4);
		if (n < 0) return R(fcntl(o, F_DUPFD, 5));
		if (n == 3 || n == 4 || n == sock) return -EBADF;
		return R(dup2(o, n)); }
	default: return -ENOSYS;
	}
}

// SHA-256 (FIPS 180-4) of the module, streamed in 1 MiB reads.
static const uint32_t K[64] = { 0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,
	0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,
	0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,
	0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,
	0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,
	0xbef9a3f7,0xc67178f2 };
#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
static void sha_block(uint32_t *h, const uint8_t *p) {
	uint32_t w[64], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
	for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
	for (int i = 16; i < 64; i++) w[i] = w[i - 16] + (ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3)) + w[i - 7] + (ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10));
	for (int i = 0; i < 64; i++) {
		uint32_t t1 = k + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i], t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
		k = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
	}
	h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
}
static void sha256_fd(int fd, uint64_t size, uint8_t out32[32]) {
	uint32_t h[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
	enum { CH = 1 << 20 }; uint8_t *buf = malloc(CH + 128); if (!buf) die("oom");
	uint64_t off = 0;
	for (;;) {
		ssize_t r = pread(fd, buf, CH, off); if (r < 0) die("read wasm");
		off += r;
		if (r < CH || off == size) { // last chunk: pad in place
			size_t n = r, full = n & ~63ul; for (size_t i = 0; i < full; i += 64) sha_block(h, buf + i);
			size_t rem = n - full; memmove(buf, buf + full, rem); buf[rem++] = 0x80;
			size_t tot = rem + 8 <= 64 ? 64 : 128; memset(buf + rem, 0, tot - rem);
			uint64_t bits = off * 8; for (int i = 0; i < 8; i++) buf[tot - 1 - i] = bits >> (8 * i);
			for (size_t i = 0; i < tot; i += 64) sha_block(h, buf + i);
			break;
		}
		for (size_t i = 0; i < CH; i += 64) sha_block(h, buf + i);
	}
	if (off != size) { dprintf(2, "kwrun: module changed while hashing\n"); _exit(127); }
	free(buf);
	for (int i = 0; i < 8; i++) { out32[4 * i] = h[i] >> 24; out32[4 * i + 1] = h[i] >> 16; out32[4 * i + 2] = h[i] >> 8; out32[4 * i + 3] = h[i]; }
}
// The module's sha256, cached in the xattr user.kwrun.sha256 as "<64 hex> <ino> <size> <mtime ns>" so a module is
// hashed once, not every run (a whole-file hash is seconds for a 48 MB module in the guest). A stale cache needs a
// write that keeps size and mtime; an object the host stores is still checked against the hash by R2 on upload.
// A sidecar "<module>.sha256" holding "<64 hex> <size>", written where the module is built or uploaded, is used first
// when its size matches and it is not older than the module, so even the first run on a VM does not hash.
static int hexsha(const char *t, uint8_t sha[32]) {
	static const char *hx = "0123456789abcdef"; int ok = 1;
	for (int i = 0; i < 32 && ok; i++) { const char *a = strchr(hx, t[2 * i]), *b = strchr(hx, t[2 * i + 1]); ok = t[2 * i] && t[2 * i + 1] && a && b; if (ok) sha[i] = (a - hx) << 4 | (b - hx); }
	return ok;
}
static int sidecar_sha(const char *path, const struct stat *s, uint8_t sha[32]) {
	char sp[4096], t[128]; struct stat ss;
	if (snprintf(sp, sizeof sp, "%s.sha256", path) >= (int)sizeof sp) return 0;
	int f = open(sp, O_RDONLY | O_CLOEXEC); if (f < 0) return 0;
	ssize_t n = fstat(f, &ss) == 0 ? read(f, t, sizeof t - 1) : -1; close(f);
	if (n < 66 || t[64] != ' ') return 0;
	t[n] = 0;
	if (strtoull(t + 65, NULL, 10) != (unsigned long long)s->st_size) return 0;
	if (ss.st_mtim.tv_sec < s->st_mtim.tv_sec || (ss.st_mtim.tv_sec == s->st_mtim.tv_sec && ss.st_mtim.tv_nsec < s->st_mtim.tv_nsec)) return 0;
	return hexsha(t, sha);
}
static void module_sha(const char *path, int fd, const struct stat *s, uint8_t sha[32]) {
	if (sidecar_sha(path, s, sha)) return;
	char want[160], got[160]; static const char *hx = "0123456789abcdef";
	int wl = snprintf(want, sizeof want, " %llu %llu %llu", (unsigned long long)s->st_ino, (unsigned long long)s->st_size,
		(unsigned long long)(s->st_mtim.tv_sec * 1000000000ull + s->st_mtim.tv_nsec));
	ssize_t gl = fgetxattr(fd, "user.kwrun.sha256", got, sizeof got - 1);
	if (gl == 64 + wl && memcmp(got + 64, want, wl) == 0) {
		int ok = 1;
		for (int i = 0; i < 32 && ok; i++) { const char *a = strchr(hx, got[2 * i]), *b = strchr(hx, got[2 * i + 1]); ok = a && b && *a && *b; if (ok) sha[i] = (a - hx) << 4 | (b - hx); }
		if (ok) return;
	}
	sha256_fd(fd, s->st_size, sha);
	for (int i = 0; i < 32; i++) { got[2 * i] = hx[sha[i] >> 4]; got[2 * i + 1] = hx[sha[i] & 15]; }
	memcpy(got + 64, want, wl);
	(void)fsetxattr(fd, "user.kwrun.sha256", got, 64 + wl, 0); // best effort: no xattrs means hashing every run
}

int main(int argc, char **argv, char **envp) {
	if (argc < 2) { dprintf(2, "usage: kwrun prog.wasm [args...]\n"); return 2; }
	for (char **e = envp; *e; e++) if (!strcmp(*e, "KWT=1")) kwt = 1;
	if (kwt) T[0] = now_s();
	int w0 = open(argv[1], O_RDONLY | O_CLOEXEC); if (w0 < 0) die(argv[1]);
	int wf = fcntl(w0, F_DUPFD_CLOEXEC, 10); close(w0); // the host pulls a module it lacks with OP_PREAD on this fd
	struct stat ws; if (fstat(wf, &ws) < 0) die("fstat");
	uint8_t sha[32]; module_sha(argv[1], wf, &ws, sha);
	if (kwt) T[1] = now_s();
	size_t slen = 0; int envc = 0;
	for (int i = 1; i < argc; i++) slen += strlen(argv[i]) + 1;
	for (char **e = envp; *e; e++, envc++) slen += strlen(*e) + 1;
	size_t blen = 52 + slen;
	uint8_t *h = malloc(8 + blen); if (!h) die("oom");
	put32(h, blen + 4); put32(h + 4, OP_HELLO_REF); put32(h + 8, argc - 1); put32(h + 12, envc); put32(h + 16, wf); put64(h + 20, ws.st_size);
	memcpy(h + 28, sha, 32);
	uint8_t *p = h + 60;
	for (int i = 1; i < argc; i++) { size_t l = strlen(argv[i]) + 1; memcpy(p, argv[i], l); p += l; }
	for (char **e = envp; *e; e++) { size_t l = strlen(*e) + 1; memcpy(p, *e, l); p += l; }
	// fds 3 and 4 are the WASI preopens "/" and "."; everything kwrun owns lives at >= 5.
	int s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0); if (s < 0) die("socket");
	sock = fcntl(s, F_DUPFD_CLOEXEC, 10); close(s);
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = PORT };
	if (connect(sock, (struct sockaddr *)&a, sizeof a) < 0) die("connect host (wasmexec off?)");
	if (kwt) T[2] = now_s();
	int r3 = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC), r4 = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
	if (r3 < 0 || r4 < 0) die("open preopens");
	if (r3 != 3) { dup2(r3, 3); close(r3); } if (r4 != 4) { dup2(r4, 4); close(r4); }
	fcntl(3, F_SETFD, FD_CLOEXEC); fcntl(4, F_SETFD, FD_CLOEXEC);
	writen(sock, h, 8 + blen); free(h);
	if (kwt) T[3] = now_s();
	uint8_t *req = NULL; size_t reqcap = 0;
	for (;;) {
		uint8_t hd[8]; readn(hd, 8);
		if (kwt) { if (!frames) T[4] = now_s(); frames++; }
		uint32_t len = u32(hd) - 4, op = u32(hd + 4); // len counts the op word
		if (len + 1 > reqcap) { reqcap = len + 1 + (1 << 16); req = realloc(req, reqcap); if (!req) die("oom"); }
		readn(req, len); req[len] = 0; // paths are NUL terminated by the host; the extra byte keeps b[len-1] in bounds
		size_t pl = 0; int64_t ret;
		if (op == OP_BATCH) { // repeated [u32 len][u32 op][body]: every reply is [i32 ret][u32 plen][payload], concatenated
			size_t at = 0;
			for (uint32_t o = 0; o + 8 <= len;) { uint32_t l = u32(req + o), sop = u32(req + o + 4); size_t q;
				room(at + 8); int64_t rr = one(sop, req + o + 8, l, &q, at + 8);
				put32(out + 8 + at, (uint32_t)(int32_t)rr); put32(out + 8 + at + 4, q); at += 8 + q; o += 8 + l; }
			ret = 0; pl = at;
		} else ret = one(op, req, len, &pl, 0);
		room(pl); put32(out, 4 + pl); put32(out + 4, (uint32_t)(int32_t)ret);
		writen(sock, out, 8 + pl);
	}
}
