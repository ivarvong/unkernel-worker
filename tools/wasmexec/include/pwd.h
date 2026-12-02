// SPDX-License-Identifier: MIT
// pwd.h for WASI programs under kwrun (wasi-libc has none): one user, see kwcompat.c.
#ifndef KW_PWD_H
#define KW_PWD_H
#include <sys/types.h>
struct passwd { char *pw_name, *pw_passwd; uid_t pw_uid; gid_t pw_gid; char *pw_gecos, *pw_dir, *pw_shell; };
struct passwd *getpwuid(uid_t); struct passwd *getpwnam(const char *);
int getpwuid_r(uid_t, struct passwd *, char *, size_t, struct passwd **);
int getpwnam_r(const char *, struct passwd *, char *, size_t, struct passwd **);
void setpwent(void); void endpwent(void); struct passwd *getpwent(void);
#endif
