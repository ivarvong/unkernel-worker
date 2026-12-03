// SPDX-License-Identifier: MIT
// grp.h for WASI programs under kwrun (wasi-libc has none): one group, see kwcompat.c.
#ifndef KW_GRP_H
#define KW_GRP_H
#include <sys/types.h>
struct group { char *gr_name, *gr_passwd; gid_t gr_gid; char **gr_mem; };
struct group *getgrgid(gid_t); struct group *getgrnam(const char *);
int getgrgid_r(gid_t, struct group *, char *, size_t, struct group **);
int getgrnam_r(const char *, struct group *, char *, size_t, struct group **);
void setgrent(void); void endgrent(void); struct group *getgrent(void);
#endif
