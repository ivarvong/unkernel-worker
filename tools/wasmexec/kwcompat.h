// SPDX-License-Identifier: MIT
// kwcompat.h: declarations of the POSIX calls wasi-libc leaves out, for programs built to run under kwrun.
// Force-include it (-include kwcompat.h) and link libkwcompat.a (kwcompat.c, kwstat.c). The id and process calls
// answer as a single unprivileged user with no children. The archive also wraps calls wasi-libc has but cannot
// serve: chmod, fchmod and fchmodat (kwhost imports that kwrun executes in the guest), stat, lstat, fstat and
// fstatat (with the guest's permission bits and owner), open, openat, mkdir and mkdirat (the mode reaches the
// guest), statvfs and fstatvfs (fixed values). Link with
//   -Wl,-u,kw_anchor -lkwcompat -Wl,--wrap=stat,--wrap=lstat,--wrap=fstat,--wrap=fstatat,--wrap=chmod,--wrap=fchmod,--wrap=fchmodat,--wrap=statvfs,--wrap=fstatvfs,--wrap=open,--wrap=openat,--wrap=mkdir,--wrap=mkdirat
#ifndef KWCOMPAT_H
#define KWCOMPAT_H
#ifdef __wasi__
#include <sys/types.h>
#ifdef __cplusplus
extern "C" {
#endif
mode_t umask(mode_t);
int chown(const char *, uid_t, gid_t);
int lchown(const char *, uid_t, gid_t);
int fchown(int, uid_t, gid_t);
uid_t getuid(void); uid_t geteuid(void); gid_t getgid(void); gid_t getegid(void);
pid_t getppid(void); pid_t getpgrp(void);
int dup(int); int dup2(int, int);
int pipe(int[2]);
pid_t fork(void); pid_t vfork(void);
pid_t wait(int *); pid_t waitpid(pid_t, int *, int);
int execv(const char *, char *const[]); int execvp(const char *, char *const[]); int execve(const char *, char *const[], char *const[]);
int kill(pid_t, int);
unsigned alarm(unsigned);
int system(const char *);
int execl(const char *, const char *, ...); int execlp(const char *, const char *, ...);
struct _IO_FILE; struct _IO_FILE *popen(const char *, const char *); int pclose(struct _IO_FILE *);
pid_t setsid(void); int setpgid(pid_t, pid_t); pid_t tcgetpgrp(int); int tcsetpgrp(int, pid_t);
int setuid(uid_t); int setgid(gid_t); int seteuid(uid_t); int setegid(gid_t);
int getgroups(int, gid_t[]);
int getdtablesize(void);
int fchdir(int);
void tzset(void);
#ifndef RLIMIT_NOFILE
typedef unsigned long long rlim_t;
struct rlimit { rlim_t rlim_cur, rlim_max; };
#define RLIM_INFINITY (~0ULL)
#define RLIMIT_CPU 0
#define RLIMIT_FSIZE 1
#define RLIMIT_DATA 2
#define RLIMIT_STACK 3
#define RLIMIT_CORE 4
#define RLIMIT_NOFILE 7
#define RLIMIT_AS 9
int getrlimit(int, struct rlimit *); int setrlimit(int, const struct rlimit *);
#endif
// fcntl commands gnulib and others expect to exist; kwcompat has no dup, so they fail at run time.
#define F_DUPFD 0x4000
#define F_DUPFD_CLOEXEC 0x4001
#ifndef WIFEXITED
#define WEXITSTATUS(s) (((s) & 0xff00) >> 8)
#define WTERMSIG(s) ((s) & 0x7f)
#define WSTOPSIG(s) WEXITSTATUS(s)
#define WIFEXITED(s) (!WTERMSIG(s))
#define WIFSTOPPED(s) ((short)((((s) & 0xffff) * 0x10001U) >> 8) > 0x7f00)
#define WIFSIGNALED(s) (((s) & 0xffff) - 1U < 0xffu)
#define WCOREDUMP(s) ((s) & 0x80)
#define WNOHANG 1
#define WUNTRACED 2
#endif
#ifdef __cplusplus
}
#endif
#endif
#endif
