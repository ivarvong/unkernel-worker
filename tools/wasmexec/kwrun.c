// SPDX-License-Identifier: MIT
// kwrun: run a WebAssembly (WASI preview1) program on the HOST as compiled code, with this guest process as its
// syscall proxy. `kwrun prog.wasm args...` (or `./prog.wasm args...` through binfmt_misc) sends the module, argv,
// environ to the host over AF_VSOCK port 5556 (src/wasmexec.ts), then executes the host's file/process requests
// as real Linux syscalls in this process, so fds 0/1/2, pipes, redirection, cwd and exit codes are the shell's.
// WASI fd n == this process's fd n: fds 3 and 4 are the preopens "/" and ".".
//
// Wire (little endian). guest->host HELLO: [u32 len][u32 op=0][u32 argc][u32 envc][u32 wasmlen][argv\0..][env\0..][wasm]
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
#include <sys/syscall.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define PORT 5556
enum { OP_HELLO = 0, OP_EXIT = 1, OP_WRITEV = 2, OP_READ = 3, OP_PREAD = 4, OP_PWRITE = 5, OP_OPENAT = 6, OP_CLOSE = 7,
	OP_SEEK = 8, OP_FSTAT = 9, OP_FSTATAT = 10, OP_GETDENTS = 11, OP_MKDIRAT = 12, OP_UNLINKAT = 13, OP_RENAMEAT = 14,
	OP_GETFL = 15, OP_READLINKAT = 16, OP_FTRUNCATE = 17, OP_FSYNC = 18, OP_BATCH = 19, OP_CHMOD = 20, OP_UTIMENS = 21, OP_DUP = 22, OP_SYMLINKAT = 23, OP_LINKAT = 24, OP_UMASK = 25 };

static int sock;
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
	case OP_EXIT: _exit((int)u32(b));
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

int main(int argc, char **argv, char **envp) {
	if (argc < 2) { dprintf(2, "usage: kwrun prog.wasm [args...]\n"); return 2; }
	int wf = open(argv[1], O_RDONLY | O_CLOEXEC); if (wf < 0) die(argv[1]);
	struct stat ws; if (fstat(wf, &ws) < 0) die("fstat");
	size_t slen = 0; int envc = 0;
	for (int i = 1; i < argc; i++) slen += strlen(argv[i]) + 1;
	for (char **e = envp; *e; e++, envc++) slen += strlen(*e) + 1;
	size_t blen = 12 + slen + ws.st_size;
	uint8_t *h = malloc(8 + blen); if (!h) die("oom");
	put32(h, blen + 4); put32(h + 4, OP_HELLO); put32(h + 8, argc - 1); put32(h + 12, envc); put32(h + 16, ws.st_size);
	uint8_t *p = h + 20;
	for (int i = 1; i < argc; i++) { size_t l = strlen(argv[i]) + 1; memcpy(p, argv[i], l); p += l; }
	for (char **e = envp; *e; e++) { size_t l = strlen(*e) + 1; memcpy(p, *e, l); p += l; }
	for (size_t got = 0; got < (size_t)ws.st_size;) { ssize_t r = read(wf, p + got, ws.st_size - got); if (r <= 0) die("read wasm"); got += r; }
	close(wf);
	// fds 3 and 4 are the WASI preopens "/" and "."; everything kwrun owns lives at >= 5.
	int s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0); if (s < 0) die("socket");
	sock = fcntl(s, F_DUPFD_CLOEXEC, 10); close(s);
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = PORT };
	if (connect(sock, (struct sockaddr *)&a, sizeof a) < 0) die("connect host (wasmexec off?)");
	int r3 = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC), r4 = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
	if (r3 < 0 || r4 < 0) die("open preopens");
	if (r3 != 3) { dup2(r3, 3); close(r3); } if (r4 != 4) { dup2(r4, 4); close(r4); }
	fcntl(3, F_SETFD, FD_CLOEXEC); fcntl(4, F_SETFD, FD_CLOEXEC);
	writen(sock, h, 8 + blen); free(h);
	uint8_t *req = NULL; size_t reqcap = 0;
	for (;;) {
		uint8_t hd[8]; readn(hd, 8);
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
