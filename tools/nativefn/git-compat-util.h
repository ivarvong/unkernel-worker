/* SPDX-License-Identifier: GPL-2.0-only (mirrors definitions from git's git-compat-util.h) */
/* Minimal stand-in for git's git-compat-util.h, enough to build diff-delta.c and sha1dc/ to wasm
 * (host.c). Mirrors the definitions those files use; git's die() overflow paths are not needed. */
#ifndef GIT_COMPAT_UTIL_H
#define GIT_COMPAT_UTIL_H
#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#define FLEX_ARRAY /* C99 flexible array member, as git does */
#define MEMZERO_ARRAY(x, n) memset((x), 0, sizeof(*(x)) * (n))
static inline size_t st_left_shift(size_t a, unsigned s) { return a << s; }
static inline unsigned long cast_size_t_to_ulong(size_t a) { return (unsigned long)a; }
#endif
