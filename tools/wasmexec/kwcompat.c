// SPDX-License-Identifier: MIT
// kwcompat: what a WASI program run by kwrun needs beyond wasi-libc (see kwcompat.h), and the cwd.
//   zig cc -target wasm32-wasi -O2 -c kwcompat.c -o kwcompat.o
#include <errno.h>
#include <stdarg.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <stdio.h>
#include <pwd.h>
#include <grp.h>
#include "kwcompat.h"

// wasi-libc starts every program in "/"; kwrun passes the real cwd as PWD and preopens it as fd 4.
__attribute__((constructor)) static void kwcwd(void) {
	const char *p = getenv("PWD");
	if (p && p[0] == '/' && p[1]) chdir(p);
}

// kwhost.chmod(path, len, mode) -> 0 or -errno (Linux); the path is absolute. Served by src/wasmexec.ts -> kwrun.
__attribute__((import_module("kwhost"), import_name("chmod"))) int kw_chmod(const char *path, unsigned len, unsigned mode);
__attribute__((import_module("kwhost"), import_name("fchmod"))) int kw_fchmod(int fd, unsigned mode);

// umask is kwrun's own. open and mkdir: WASI's calls carry no mode, so kwhost.mode names it for the next one.
__attribute__((import_module("kwhost"), import_name("umask"))) int kw_umask(unsigned mask);
__attribute__((import_module("kwhost"), import_name("mode"))) void kw_mode(unsigned mode);
mode_t umask(mode_t m) { return kw_umask(m & 0777); }
int __real_open(const char *, int, ...); int __real_openat(int, const char *, int, ...);
int __real_mkdir(const char *, mode_t); int __real_mkdirat(int, const char *, mode_t);
int __wrap_open(const char *p, int fl, ...) { if (fl & O_CREAT) { va_list a; va_start(a, fl); kw_mode(va_arg(a, mode_t)); va_end(a); } return __real_open(p, fl); }
int __wrap_openat(int d, const char *p, int fl, ...) { if (fl & O_CREAT) { va_list a; va_start(a, fl); kw_mode(va_arg(a, mode_t)); va_end(a); } return __real_openat(d, p, fl); }
int __wrap_mkdir(const char *p, mode_t m) { kw_mode(m); return __real_mkdir(p, m); }
int __wrap_mkdirat(int d, const char *p, mode_t m) { kw_mode(m); return __real_mkdirat(d, p, m); }
static int ret(int r) { if (r < 0) { errno = r == -2 ? ENOENT : r == -13 ? EACCES : r == -1 ? EPERM : r == -30 ? EROFS : r == -38 ? ENOSYS : EIO; return -1; } return 0; }
int __wrap_chmod(const char *path, mode_t mode) {
	char buf[4096];
	if (path[0] != '/') { // absolute for the guest
		if (!getcwd(buf, sizeof buf)) return -1;
		size_t n = strlen(buf); if (n + strlen(path) + 2 > sizeof buf) { errno = ENAMETOOLONG; return -1; }
		if (n > 1) buf[n++] = '/'; strcpy(buf + n, path); path = buf;
	}
	return ret(kw_chmod(path, strlen(path), mode));
}
int __wrap_fchmod(int fd, mode_t mode) { return ret(kw_fchmod(fd, mode)); }
int __wrap_fchmodat(int dirfd, const char *path, mode_t mode, int flags) { if (dirfd != AT_FDCWD && path[0] != '/') { errno = ENOSYS; return -1; } return __wrap_chmod(path, mode); }
int chown(const char *p, uid_t u, gid_t g) { return 0; }
int lchown(const char *p, uid_t u, gid_t g) { return 0; }
int fchown(int fd, uid_t u, gid_t g) { return 0; }
uid_t getuid(void) { return 1000; } uid_t geteuid(void) { return 1000; } gid_t getgid(void) { return 1000; } gid_t getegid(void) { return 1000; }
pid_t getppid(void) { return 1; } pid_t getpgrp(void) { return 2; }
__attribute__((import_module("kwhost"), import_name("dup"))) int kw_dup(int old, int nfd);
int dup(int fd) { int r = kw_dup(fd, -1); if (r < 0) { errno = r == -9 ? EBADF : r == -24 ? EMFILE : EIO; return -1; } return r; }
int dup2(int a, int b) { if (b < 0) { errno = EBADF; return -1; } int r = kw_dup(a, b); if (r < 0) { errno = r == -9 ? EBADF : EIO; return -1; } return r; }
int pipe(int fd[2]) { errno = ENOSYS; return -1; }
pid_t fork(void) { errno = ENOSYS; return -1; } pid_t vfork(void) { errno = ENOSYS; return -1; }
pid_t wait(int *s) { errno = ECHILD; return -1; } pid_t waitpid(pid_t p, int *s, int o) { errno = ECHILD; return -1; }
int execv(const char *p, char *const a[]) { errno = ENOSYS; return -1; } int execvp(const char *p, char *const a[]) { errno = ENOSYS; return -1; }
int execve(const char *p, char *const a[], char *const e[]) { errno = ENOSYS; return -1; }
int kill(pid_t p, int s) { errno = EPERM; return -1; }
unsigned alarm(unsigned s) { return 0; }
int system(const char *c) { if (!c) return 0; errno = ENOSYS; return -1; }
int execl(const char *p, const char *a, ...) { errno = ENOSYS; return -1; } int execlp(const char *p, const char *a, ...) { errno = ENOSYS; return -1; }
FILE *popen(const char *c, const char *m) { errno = ENOSYS; return NULL; } int pclose(FILE *f) { errno = ECHILD; return -1; }
pid_t setsid(void) { errno = EPERM; return -1; } int setpgid(pid_t a, pid_t b) { return 0; } pid_t tcgetpgrp(int fd) { return 2; } int tcsetpgrp(int fd, pid_t p) { return 0; }
int setuid(uid_t u) { return u == 1000 ? 0 : (errno = EPERM, -1); } int setgid(gid_t g) { return g == 1000 ? 0 : (errno = EPERM, -1); }
int seteuid(uid_t u) { return setuid(u); } int setegid(gid_t g) { return setgid(g); }
int getgroups(int n, gid_t g[]) { if (n > 0) g[0] = 1000; return 1; }
int getdtablesize(void) { return 1024; }
int getrlimit(int r, struct rlimit *l) { l->rlim_cur = l->rlim_max = r == RLIMIT_NOFILE ? 1024 : RLIM_INFINITY; return 0; } int setrlimit(int r, const struct rlimit *l) { return 0; }
// fchdir: kwrun's fd n is this program's fd n, so /proc/self/fd/n (read by kwrun) names the directory.
int fchdir(int fd) { char l[40], p[4096]; snprintf(l, sizeof l, "/proc/self/fd/%d", fd); ssize_t n = readlink(l, p, sizeof p - 1); if (n <= 0) { errno = EBADF; return -1; } p[n] = 0; return chdir(p); }
// One user and one group, as the id calls above say.
static struct passwd pw = { "user", "x", 1000, 1000, "", "/home/user", "/bin/sh" };
static char *nomem[] = { 0 };
static struct group gr = { "user", "x", 1000, nomem };
struct passwd *getpwuid(uid_t u) { return u == 1000 ? &pw : 0; } struct passwd *getpwnam(const char *n) { return strcmp(n, "user") ? 0 : &pw; }
int getpwuid_r(uid_t u, struct passwd *p, char *b, size_t n, struct passwd **r) { *r = u == 1000 ? (*p = pw, p) : 0; return 0; }
int getpwnam_r(const char *s, struct passwd *p, char *b, size_t n, struct passwd **r) { *r = strcmp(s, "user") ? 0 : (*p = pw, p); return 0; }
void setpwent(void) {} void endpwent(void) {} struct passwd *getpwent(void) { return 0; }
struct group *getgrgid(gid_t g) { return g == 1000 ? &gr : 0; } struct group *getgrnam(const char *n) { return strcmp(n, "user") ? 0 : &gr; }
int getgrgid_r(gid_t g, struct group *p, char *b, size_t n, struct group **r) { *r = g == 1000 ? (*p = gr, p) : 0; return 0; }
int getgrnam_r(const char *s, struct group *p, char *b, size_t n, struct group **r) { *r = strcmp(s, "user") ? 0 : (*p = gr, p); return 0; }
void setgrent(void) {} void endgrent(void) {} struct group *getgrent(void) { return 0; }
__attribute__((weak)) void tzset(void) {} // UTC; weak: gawk brings its own
static int vfs(struct statvfs *v) { memset(v, 0, sizeof *v); v->f_bsize = v->f_frsize = 4096; v->f_blocks = v->f_bfree = v->f_bavail = 1 << 20; v->f_files = v->f_ffree = v->f_favail = 1 << 20; v->f_namemax = 255; return 0; }
int __wrap_statvfs(const char *p, struct statvfs *v) { struct stat s; if (stat(p, &s) < 0) return -1; return vfs(v); }
int __wrap_fstatvfs(int fd, struct statvfs *v) { struct stat s; if (fstat(fd, &s) < 0) return -1; return vfs(v); }
// Link as an archive with -Wl,-u,kw_anchor so the constructor above is kept: -L. -Wl,-u,kw_anchor -lkwcompat
int kw_anchor;
