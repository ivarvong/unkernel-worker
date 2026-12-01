/* Stubs for POSIX calls wasi-libc (preview1) lacks. Process/socket/signal calls fail with ENOSYS; the
 * single-process commands (rev-list, pack-objects, index-pack, fsck, cat-file...) never reach them on the paths used. */
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <sys/random.h>
#define NOSYS(ret, name, args) ret name args { errno = ENOSYS; return (ret)-1; }
struct sigaction; struct itimerval; struct sockaddr; struct sysinfo; typedef unsigned sigset_t_;
NOSYS(int, dup, (int f))
NOSYS(int, dup2, (int a, int b))
NOSYS(int, pipe, (int p[2]))
NOSYS(int, fork, (void))
NOSYS(int, kill, (int p, int s))
NOSYS(int, waitpid, (int p, int *s, int o))
NOSYS(int, execve, (const char *p, char *const a[], char *const e[]))
NOSYS(int, execvp, (const char *p, char *const a[]))
NOSYS(int, execv, (const char *p, char *const a[]))
int execl(const char *p, const char *a, ...) { errno = ENOSYS; return -1; }
int execlp(const char *p, const char *a, ...) { errno = ENOSYS; return -1; }
NOSYS(int, socket, (int a, int b, int c))
NOSYS(int, connect, (int a, const struct sockaddr *b, unsigned c))
NOSYS(int, setsockopt, (int a, int b, int c, const void *d, unsigned e))
NOSYS(int, sysinfo, (struct sysinfo *i))
NOSYS(int, getpgid, (int p))
NOSYS(int, tcgetpgrp, (int f))
int sigaction(int s, const struct sigaction *a, struct sigaction *o) { return 0; }
int sigprocmask(int h, const void *s, void *o) { return 0; }
int sigemptyset(void *s) { memset(s, 0, sizeof(long)); return 0; }
int sigfillset(void *s) { memset(s, 0xff, sizeof(long)); return 0; }
int sigaddset(void *s, int n) { return 0; }
int sigdelset(void *s, int n) { return 0; }
int setitimer(int w, const struct itimerval *v, struct itimerval *o) { return 0; }
unsigned alarm(unsigned s) { return 0; }
int getppid(void) { return 1; }
unsigned getuid(void) { return 1000; }
unsigned geteuid(void) { return 1000; }
unsigned umask(unsigned m) { return 022; }
void flockfile(FILE *f) {}
void funlockfile(FILE *f) {}
int gethostname(char *n, size_t l) { strncpy(n, "wasm", l); return 0; }
char *getpass(const char *p) { return NULL; }
void *gethostbyname(const char *n) { return NULL; }
void *getservbyname(const char *n, const char *p) { return NULL; }
const char *hstrerror(int e) { return "no resolver"; }
static int herr; int *__h_errno_location(void) { return &herr; }
char *inet_ntoa(unsigned a) { return "0.0.0.0"; }
ssize_t getrandom(void *b, size_t n, unsigned f) { size_t o = 0; while (o < n) { size_t k = n - o > 256 ? 256 : n - o; if (getentropy((char *)b + o, k)) return -1; o += k; } return n; }
static struct passwd pw;
struct passwd *getpwuid(unsigned u) { pw.pw_name = "user"; pw.pw_dir = getenv("HOME") ? getenv("HOME") : "/"; pw.pw_shell = "/bin/sh"; pw.pw_uid = u; pw.pw_gid = u; return &pw; }
struct passwd *getpwnam(const char *n) { return getpwuid(1000); }
static void rnd6(char *x) { static const char a[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"; unsigned char r[6]; getentropy(r, 6); for (int i = 0; i < 6; i++) x[i] = a[r[i] % 62]; }
int mkstemp(char *t) { size_t l = strlen(t); if (l < 6) { errno = EINVAL; return -1; } for (int i = 0; i < 100; i++) { rnd6(t + l - 6); int fd = open(t, O_RDWR | O_CREAT | O_EXCL, 0600); if (fd >= 0 || errno != EEXIST) return fd; } return -1; }
char *mkdtemp(char *t) { size_t l = strlen(t); if (l < 6) { errno = EINVAL; return NULL; } for (int i = 0; i < 100; i++) { rnd6(t + l - 6); if (!mkdir(t, 0700)) return t; if (errno != EEXIST) return NULL; } return NULL; }

/* wasm pages are 64 KiB, so git rounds core.packedGitWindowSize up to 2*64 KiB = 128 KiB. Under NO_MMAP a window is
 * a malloc + pread, so report 4 KiB to allow small windows (fewer wasted bytes per random pack access). */
int getpagesize(void) { return 4096; }
