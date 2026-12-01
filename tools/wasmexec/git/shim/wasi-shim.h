/* force-included: POSIX process/signal declarations that wasi-libc lacks; stubs in wasi-stubs.c */
#pragma once
#include <signal.h>
#include <sys/time.h>
#include <sys/types.h>
typedef struct { int si_signo; int si_code; } siginfo_t;
#ifndef SA_RESTART
#define SA_RESTART 0x10000000
#endif
#ifndef SIG_BLOCK
#define SIG_BLOCK 0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2
#endif
struct sigaction { void (*sa_handler)(int); sigset_t sa_mask; int sa_flags; };
int sigaction(int, const struct sigaction *, struct sigaction *);
int sigemptyset(sigset_t *); int sigaddset(sigset_t *, int); int sigprocmask(int, const sigset_t *, sigset_t *);
int sigfillset(sigset_t *); int sigdelset(sigset_t *, int);
#define ITIMER_REAL 0
struct itimerval { struct timeval it_interval, it_value; };
int setitimer(int, const struct itimerval *, struct itimerval *);
pid_t fork(void); int pipe(int[2]); int dup(int); int dup2(int, int); int kill(pid_t, int);
int execv(const char *, char *const[]); int execvp(const char *, char *const[]); int execve(const char *, char *const[], char *const[]);
unsigned alarm(unsigned); pid_t getppid(void); uid_t getuid(void); uid_t geteuid(void); gid_t getgid(void); gid_t getegid(void);
pid_t setsid(void); pid_t getpgid(pid_t); int setpgid(pid_t, pid_t); pid_t tcgetpgrp(int);
mode_t umask(mode_t);
#define SO_KEEPALIVE 9
#include <stdio.h>
void flockfile(FILE *); void funlockfile(FILE *);
int execl(const char *, const char *, ...); int execlp(const char *, const char *, ...);
