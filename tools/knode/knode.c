// SPDX-License-Identifier: GPL-2.0-or-later
// knode: run a node script on the host's V8 (nodeperf). The JS executes in a host isolate; this process
// stays in the guest and performs the file system calls, processes, sockets and stdio for it, with its own
// credentials, cwd and mounts. AF_VSOCK to CID 2, port 1030. Frames are u32 LE length + body.
//   us -> host  HELLO  "KNODE2\0" cwd\0 argc\0 argv...\0 envc\0 env...\0
//   host -> us  id(u32) op(u8) args...
//   us -> host  kind(u8) id(u32) ...: kind 0 = reply to request id: status(i32, 0 or -errno) payload;
//               kind 1 = event on handle id: type(u8) payload
// Requests:
//   1 READ path\0 | 2 STAT path\0 | 3 LSTAT path\0 | 4 READDIR path\0 | 5 WRITE flags(u32) path\0 data
//   6 MKDIR mode(u32) path\0 | 7 UNLINK path\0 | 10 REALPATH path\0 | 21 RMDIR path\0 | 22 RENAME a\0 b\0
//   11 SPAWN flags(u32) cwd\0 argc\0 argv...\0 envc\0 env...\0 -> handle(u32) pid(u32); flags: 1 stdin pipe,
//      2 stdout inherit, 4 stderr inherit, 8 stdin inherit. Events on it: 1 stdout data, 2 stderr data, 3 exit i32
//      (exit code, or 128+signal)
//   12 STDIN handle(u32) data | 13 STDIN_END handle(u32) | 14 KILL handle(u32) sig(u32)
//   15 LISTEN port(u32) host\0 -> handle(u32) port(u32); events: 4 accept conn-handle(u32) peerport(u32) peer\0
//   16 SEND handle(u32) data | 17 SHUT handle(u32) | 18 CLOSE handle(u32); conn events: 1 data, 5 end
//   19 CONNECT port(u32) host\0 -> handle(u32)
//   20 STDIN_READ -> our stdin to EOF (data)
// No reply: 8 OUT fd(u8) data | 9 EXIT code(u8)
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

extern char **environ;
static int s;
static char *buf; static size_t cap, len;

static void need(size_t n) { if (len + n > cap) { while (len + n > cap) cap = cap ? cap * 2 : 65536; buf = realloc(buf, cap); if (!buf) _exit(70); } }
static void put(const void *p, size_t n) { need(n); memcpy(buf + len, p, n); len += n; }
static void put32(uint32_t v) { put(&v, 4); }
static void puts0(const char *p) { put(p, strlen(p) + 1); }
static int wall(int fd, const void *p, size_t n) { const char *c = p; while (n) { ssize_t w = write(fd, c, n); if (w < 0) { if (errno == EINTR) continue; if (errno == EAGAIN) { struct pollfd q = { fd, POLLOUT, 0 }; poll(&q, 1, -1); continue; } return -1; } c += w; n -= w; } return 0; }
static void send_frame(void) { uint32_t l = len; if (wall(s, &l, 4) || wall(s, buf, len)) _exit(71); }
static void reply(uint32_t id, int32_t st) { len = 0; uint8_t k = 0; put(&k, 1); put32(id); put(&st, 4); }
static void event(uint32_t h, uint8_t type) { len = 0; uint8_t k = 1; put(&k, 1); put32(h); put(&type, 1); }

/* Handles: children (pid, stdin, stdout, stderr fds) and sockets (listen or conn). */
enum { H_FREE, H_CHILD, H_LISTEN, H_CONN };
struct h { int kind; pid_t pid; int in, out, err; int fd; int exited; int status; };
#define NH 256
static struct h hs[NH];
static int hnew(int kind) { for (int i = 1; i < NH; i++) if (hs[i].kind == H_FREE) { memset(&hs[i], 0, sizeof hs[i]); hs[i].kind = kind; hs[i].in = hs[i].out = hs[i].err = hs[i].fd = -1; return i; } return -1; }
static int sigpipe_[2];
static void on_chld(int sig) { (void)sig; int e = errno; char c = 1; (void)!write(sigpipe_[1], &c, 1); errno = e; }

static void do_read(uint32_t id, const char *path) {
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) { reply(id, -errno); return; }
	reply(id, 0);
	for (;;) { need(65536); ssize_t r = read(fd, buf + len, 65536); if (r < 0) { if (errno == EINTR) continue; int e = errno; close(fd); reply(id, -e); return; } if (!r) break; len += r; }
	close(fd);
}
static void do_stat(uint32_t id, const char *path, int l) {
	struct stat st;
	if ((l ? lstat(path, &st) : stat(path, &st)) < 0) { reply(id, -errno); return; }
	char t[256];
	int n = snprintf(t, sizeof t, "%u %lld %lld.%09ld %llu %lu %u %u %lld.%09ld %lld.%09ld %lld %llu", st.st_mode, (long long)st.st_size, (long long)st.st_mtim.tv_sec, st.st_mtim.tv_nsec, (unsigned long long)st.st_ino, (unsigned long)st.st_nlink, st.st_uid, st.st_gid, (long long)st.st_atim.tv_sec, st.st_atim.tv_nsec, (long long)st.st_ctim.tv_sec, st.st_ctim.tv_nsec, (long long)st.st_blocks, (unsigned long long)st.st_dev);
	reply(id, 0); put(t, n);
}
static void do_readdir(uint32_t id, const char *path) {
	DIR *d = opendir(path);
	if (!d) { reply(id, -errno); return; }
	reply(id, 0);
	struct dirent *e;
	while ((e = readdir(d))) { if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue; char ty = e->d_type == DT_DIR ? 'd' : e->d_type == DT_LNK ? 'l' : e->d_type == DT_REG ? 'f' : '?'; put(&ty, 1); puts0(e->d_name); }
	closedir(d);
}
static void do_write(uint32_t id, uint32_t flags, const char *path, const char *data, size_t n) {
	int fd = open(path, O_WRONLY | O_CREAT | O_CLOEXEC | ((flags & 1) ? O_APPEND : O_TRUNC), 0666);
	if (fd < 0) { reply(id, -errno); return; }
	if (wall(fd, data, n) < 0) { int e = errno; close(fd); reply(id, -e); return; }
	reply(id, close(fd) < 0 ? -errno : 0);
}
static void out(int fd, const char *p, size_t n) { (void)wall(fd, p, n); }

static char **strv(char **p, int n) { char **v = calloc(n + 1, sizeof *v); for (int i = 0; i < n; i++) { v[i] = *p; *p += strlen(*p) + 1; } return v; }
static void do_spawn(uint32_t id, char *p) {
	uint32_t fl; memcpy(&fl, p, 4); p += 4;
	char *cwd = p; p += strlen(p) + 1;
	int argc = atoi(p); p += strlen(p) + 1; char **argv = strv(&p, argc);
	int envc = atoi(p); p += strlen(p) + 1; char **envp = strv(&p, envc);
	int pin[2] = { -1, -1 }, pout[2] = { -1, -1 }, perr[2] = { -1, -1 }, pex[2];
	if (((fl & 1) && pipe2(pin, O_CLOEXEC)) || (!(fl & 2) && pipe2(pout, O_CLOEXEC)) || (!(fl & 4) && pipe2(perr, O_CLOEXEC)) || pipe2(pex, O_CLOEXEC)) { reply(id, -errno); goto out; }
	int h = hnew(H_CHILD);
	if (h < 0) { reply(id, -EMFILE); goto out; }
	pid_t pid = fork();
	if (pid < 0) { hs[h].kind = H_FREE; reply(id, -errno); goto out; }
	if (pid == 0) {
		signal(SIGCHLD, SIG_DFL); signal(SIGPIPE, SIG_DFL);
		if (fl & 1) dup2(pin[0], 0); else if (!(fl & 8)) { int nul = open("/dev/null", O_RDONLY); dup2(nul, 0); }
		if (!(fl & 2)) dup2(pout[1], 1);
		if (!(fl & 4)) dup2(perr[1], 2);
		if (*cwd && chdir(cwd) < 0) { int e = errno; (void)!write(pex[1], &e, 4); _exit(127); }
		execvpe(argv[0], argv, envp);
		int e = errno; (void)!write(pex[1], &e, 4); _exit(127);
	}
	close(pex[1]);
	int e = 0;
	ssize_t r; while ((r = read(pex[0], &e, 4)) < 0 && errno == EINTR) {}
	close(pex[0]);
	if (pin[0] >= 0) close(pin[0]);
	if (pout[1] >= 0) close(pout[1]);
	if (perr[1] >= 0) close(perr[1]);
	hs[h].pid = pid; hs[h].in = pin[1]; hs[h].out = pout[0]; hs[h].err = perr[0];
	if (r == 4) { /* exec failed: the child already exited with 127 */ waitpid(pid, 0, 0); if (hs[h].in >= 0) close(hs[h].in); if (hs[h].out >= 0) close(hs[h].out); if (hs[h].err >= 0) close(hs[h].err); hs[h].kind = H_FREE; reply(id, -e); goto out; }
	if (hs[h].out >= 0) fcntl(hs[h].out, F_SETFL, O_NONBLOCK);
	if (hs[h].err >= 0) fcntl(hs[h].err, F_SETFL, O_NONBLOCK);
	reply(id, 0); put32(h); put32(pid);
out:
	free(argv); free(envp);
}
static int parse_addr(const char *host, uint32_t port, struct sockaddr_in *a) {
	memset(a, 0, sizeof *a); a->sin_family = AF_INET; a->sin_port = htons(port);
	if (!*host || !strcmp(host, "localhost")) host = "127.0.0.1";
	if (!strcmp(host, "::") || !strcmp(host, "0.0.0.0")) host = "0.0.0.0";
	return inet_pton(AF_INET, host, &a->sin_addr) == 1 ? 0 : -1;
}
static void do_listen(uint32_t id, uint32_t port, const char *host) {
	struct sockaddr_in a;
	if (parse_addr(host, port, &a)) { reply(id, -EINVAL); return; }
	int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0), one = 1;
	if (fd < 0) { reply(id, -errno); return; }
	setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
	if (bind(fd, (struct sockaddr *)&a, sizeof a) < 0 || listen(fd, 128) < 0) { int e = errno; close(fd); reply(id, -e); return; }
	socklen_t sl = sizeof a; getsockname(fd, (struct sockaddr *)&a, &sl);
	int h = hnew(H_LISTEN); if (h < 0) { close(fd); reply(id, -EMFILE); return; }
	hs[h].fd = fd;
	reply(id, 0); put32(h); put32(ntohs(a.sin_port));
}
static void do_connect(uint32_t id, uint32_t port, const char *host) {
	struct sockaddr_in a;
	if (parse_addr(host, port, &a)) { reply(id, -EINVAL); return; }
	int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0) { reply(id, -errno); return; }
	if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { int e = errno; close(fd); reply(id, -e); return; }
	{ int one = 1; setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one); }
	fcntl(fd, F_SETFL, O_NONBLOCK);
	int h = hnew(H_CONN); if (h < 0) { close(fd); reply(id, -EMFILE); return; }
	hs[h].fd = fd;
	reply(id, 0); put32(h);
}
static void child_done(int h) {
	if (hs[h].kind != H_CHILD || !hs[h].exited || hs[h].out >= 0 || hs[h].err >= 0) return;
	int st = hs[h].status, code = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
	event(h, 3); put(&code, 4); send_frame();
	if (hs[h].in >= 0) close(hs[h].in);
	hs[h].kind = H_FREE;
}
static void request(char *in, uint32_t l) {
	uint32_t id; memcpy(&id, in, 4);
	uint8_t op = in[4];
	char *p = in + 5;
	size_t pl = l - 5;
	uint32_t a32 = 0; if (pl >= 4) memcpy(&a32, p, 4);
	switch (op) {
	case 1: do_read(id, p); break;
	case 2: do_stat(id, p, 0); break;
	case 3: do_stat(id, p, 1); break;
	case 4: do_readdir(id, p); break;
	case 5: { char *path = p + 4; size_t n = strlen(path) + 1; do_write(id, a32, path, path + n, pl - 4 - n); break; }
	case 6: reply(id, mkdir(p + 4, a32) < 0 ? -errno : 0); break;
	case 7: reply(id, unlink(p) < 0 ? -errno : 0); break;
	case 8: out(p[0], p + 1, pl - 1); return;
	case 9: exit((uint8_t)p[0]);
	case 10: { char r[PATH_MAX]; if (!realpath(p, r)) reply(id, -errno); else { reply(id, 0); put(r, strlen(r)); } break; }
	case 11: do_spawn(id, p); break;
	case 12: { int h = a32; if (h <= 0 || h >= NH || hs[h].kind != H_CHILD || hs[h].in < 0) { reply(id, -EBADF); break; } reply(id, wall(hs[h].in, p + 4, pl - 4) < 0 ? -errno : 0); break; }
	case 13: { int h = a32; if (h > 0 && h < NH && hs[h].kind == H_CHILD && hs[h].in >= 0) { close(hs[h].in); hs[h].in = -1; } reply(id, 0); break; }
	case 14: { int h = a32; uint32_t sig; memcpy(&sig, p + 4, 4); if (h <= 0 || h >= NH || hs[h].kind != H_CHILD) { reply(id, -ESRCH); break; } reply(id, kill(hs[h].pid, sig) < 0 ? -errno : 0); break; }
	case 15: do_listen(id, a32, p + 4); break;
	case 16: { int h = a32; if (h <= 0 || h >= NH || hs[h].kind != H_CONN) { reply(id, -EBADF); break; } reply(id, wall(hs[h].fd, p + 4, pl - 4) < 0 ? -errno : 0); break; }
	case 17: { int h = a32; if (h > 0 && h < NH && hs[h].kind == H_CONN) shutdown(hs[h].fd, SHUT_WR); reply(id, 0); break; }
	case 18: { int h = a32; if (h > 0 && h < NH && (hs[h].kind == H_CONN || hs[h].kind == H_LISTEN)) { close(hs[h].fd); hs[h].kind = H_FREE; } reply(id, 0); break; }
	case 19: do_connect(id, a32, p + 4); break;
	case 20: { reply(id, 0); for (;;) { need(65536); ssize_t r = read(0, buf + len, 65536); if (r < 0) { if (errno == EINTR) continue; break; } if (!r) break; len += r; } break; }
	case 21: reply(id, rmdir(p) < 0 ? -errno : 0); break;
	case 22: { char *b = p + strlen(p) + 1; reply(id, rename(p, b) < 0 ? -errno : 0); break; }
	default: reply(id, -ENOSYS);
	}
	send_frame();
}

// knode --uk-sparse LIST PREFIX REF: no host session. Each LIST line "<size>\t<path>\n" becomes PREFIX<path>, sized to
// <size> (a hole: ftruncate, no data written) with REF's atime and mtime. One process for the whole list (the CI
// server's sparse checkout; a busybox `truncate` + `touch` per file cost ~1.8 ms of fork+exec each in the guest).
// Fails closed: exit 1 on the first bad line (no tab, bad size, empty, absolute or `..` path) or failed call.
static int uk_sparse(const char *list, const char *prefix, const char *ref) {
	struct stat rs;
	if (stat(ref, &rs)) { perror(ref); return 1; }
	const struct timespec ts[2] = { rs.st_atim, rs.st_mtim };
	FILE *f = fopen(list, "r");
	if (!f) { perror(list); return 1; }
	char line[PATH_MAX + 32], path[PATH_MAX];
	long n = 0;
	while (fgets(line, sizeof line, f)) {
		char *tab = strchr(line, '\t'), *end = 0, *nl = strchr(line, '\n');
		if (!tab || !nl || nl < tab) { fprintf(stderr, "uk-sparse: line %ld: no <size>\\t<path>\n", n + 1); fclose(f); return 1; }
		*tab = 0; *nl = 0;
		errno = 0; long long size = strtoll(line, &end, 10);
		const char *p = tab + 1;
		int dotdot = !strcmp(p, "..") || !strncmp(p, "../", 3) || strstr(p, "/../") || (strlen(p) >= 3 && !strcmp(p + strlen(p) - 3, "/.."));
		if (errno || end == line || *end || size < 0 || !*p || *p == '/' || dotdot) { fprintf(stderr, "uk-sparse: line %ld: bad size or path\n", n + 1); fclose(f); return 1; }
		if (snprintf(path, sizeof path, "%s%s", prefix, p) >= (int)sizeof path) { fprintf(stderr, "uk-sparse: line %ld: path too long\n", n + 1); fclose(f); return 1; }
		int fd = open(path, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);
		if (fd < 0 || ftruncate(fd, size) || futimens(fd, ts)) { perror(path); if (fd >= 0) close(fd); fclose(f); return 1; }
		close(fd); n++;
	}
	int bad = ferror(f); fclose(f);
	if (bad) { fprintf(stderr, "uk-sparse: %s: read error\n", list); return 1; }
	return 0;
}

int main(int argc, char **argv) {
	if (argc == 5 && !strcmp(argv[1], "--uk-sparse")) return uk_sparse(argv[2], argv[3], argv[4]);
	if (argc > 1 && !strcmp(argv[1], "--uk-sparse")) { fputs("usage: knode --uk-sparse LIST PREFIX REF\n", stderr); return 2; }
	signal(SIGPIPE, SIG_IGN);
	if (pipe2(sigpipe_, O_CLOEXEC | O_NONBLOCK)) return 70;
	struct sigaction sa = { 0 }; sa.sa_handler = on_chld; sa.sa_flags = SA_RESTART | SA_NOCLDSTOP; sigaction(SIGCHLD, &sa, 0);
	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0) { perror("knode: socket"); return 70; }
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = 2, .svm_port = 1030 };
	if (connect(s, (struct sockaddr *)&a, sizeof a) < 0) { perror("knode: connect to the host (port 1030)"); return 70; }
	char cwd[PATH_MAX], num[32];
	if (!getcwd(cwd, sizeof cwd)) strcpy(cwd, "/");
	len = 0; puts0("KNODE2"); puts0(cwd);
	snprintf(num, sizeof num, "%d", argc); puts0(num);
	for (int i = 0; i < argc; i++) puts0(argv[i]);
	int envc = 0; for (char **e = environ; *e; e++) envc++;
	snprintf(num, sizeof num, "%d", envc); puts0(num);
	for (char **e = environ; *e; e++) puts0(*e);
	send_frame();
	fcntl(s, F_SETFL, O_NONBLOCK);
	char *in = malloc(65536); size_t incap = 65536, have = 0;
	static char rb[65536];
	for (;;) {
		struct pollfd p[2 + 3 * NH]; int map[2 + 3 * NH], np = 0;
		p[np] = (struct pollfd){ s, POLLIN, 0 }; map[np++] = 0;
		p[np] = (struct pollfd){ sigpipe_[0], POLLIN, 0 }; map[np++] = 0;
		for (int i = 1; i < NH; i++) {
			if (hs[i].kind == H_CHILD) { if (hs[i].out >= 0) { p[np] = (struct pollfd){ hs[i].out, POLLIN, 0 }; map[np++] = i * 4 + 1; } if (hs[i].err >= 0) { p[np] = (struct pollfd){ hs[i].err, POLLIN, 0 }; map[np++] = i * 4 + 2; } }
			else if (hs[i].kind == H_LISTEN || hs[i].kind == H_CONN) { p[np] = (struct pollfd){ hs[i].fd, POLLIN, 0 }; map[np++] = i * 4 + 3; }
		}
		if (poll(p, np, -1) < 0) { if (errno == EINTR) continue; return 70; }
		if (p[1].revents) { char c[64]; while (read(sigpipe_[0], c, sizeof c) > 0) {} int st; pid_t pid; while ((pid = waitpid(-1, &st, WNOHANG)) > 0) for (int i = 1; i < NH; i++) if (hs[i].kind == H_CHILD && hs[i].pid == pid) { hs[i].exited = 1; hs[i].status = st; child_done(i); } }
		for (int k = 2; k < np; k++) {
			if (!p[k].revents) continue;
			int h = map[k] / 4, what = map[k] % 4;
			if (hs[h].kind == H_FREE) continue;
			if (what == 1 || what == 2) {
				int *fd = what == 1 ? &hs[h].out : &hs[h].err;
				ssize_t r = read(*fd, rb, sizeof rb);
				if (r > 0) { event(h, what); put(rb, r); send_frame(); }
				else if (r == 0 || (errno != EAGAIN && errno != EINTR)) { close(*fd); *fd = -1; child_done(h); }
			} else if (hs[h].kind == H_LISTEN) {
				struct sockaddr_in pa; socklen_t sl = sizeof pa;
				int c = accept4(hs[h].fd, (struct sockaddr *)&pa, &sl, SOCK_CLOEXEC | SOCK_NONBLOCK);
				if (c < 0) continue;
				{ int one = 1; setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one); }
				int ch = hnew(H_CONN); if (ch < 0) { close(c); continue; }
				hs[ch].fd = c;
				char ip[INET_ADDRSTRLEN]; inet_ntop(AF_INET, &pa.sin_addr, ip, sizeof ip);
				event(h, 4); put32(ch); put32(ntohs(pa.sin_port)); puts0(ip); send_frame();
			} else {
				ssize_t r = read(hs[h].fd, rb, sizeof rb);
				if (r > 0) { event(h, 1); put(rb, r); send_frame(); }
				else if (r == 0 || (errno != EAGAIN && errno != EINTR)) { event(h, 5); send_frame(); close(hs[h].fd); hs[h].kind = H_FREE; }
			}
		}
		if (p[0].revents) {
			for (;;) {
				if (have + 65536 > incap) { incap = (have + 65536) * 2; in = realloc(in, incap); }
				ssize_t r = read(s, in + have, incap - have);
				if (r < 0) { if (errno == EINTR) continue; if (errno == EAGAIN) break; return 70; }
				if (r == 0) { fprintf(stderr, "knode: the host closed the connection\n"); return 70; }
				have += r;
			}
			size_t at = 0;
			while (have - at >= 4) {
				uint32_t l; memcpy(&l, in + at, 4);
				if (have - at < 4 + (size_t)l) break;
				char save = 0; int last = at + 4 + l < have; if (last) save = in[at + 4 + l];
				if (at + 4 + l >= incap) { incap += 1; in = realloc(in, incap); }
				in[at + 4 + l] = 0; // NUL-terminate the frame for string args
				request(in + at + 4, l);
				if (last) in[at + 4 + l] = save;
				at += 4 + l;
			}
			memmove(in, in + at, have - at); have -= at;
		}
	}
}
