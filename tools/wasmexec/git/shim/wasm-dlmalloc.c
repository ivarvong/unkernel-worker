/* dlmalloc for wasm32-wasi, overriding zig 0.16's weak power-of-two BrkAllocator.
 * Settings follow wasi-libc's dlmalloc build: no mmap, MORECORE over memory.grow, no trim, no locks. */
#include <stddef.h>
#include <stdint.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
static void *kw_morecore(intptr_t inc) {
	static uintptr_t brk_top = 0;
	if (brk_top == 0) brk_top = __builtin_wasm_memory_size(0) * 65536;
	if (inc == 0) return (void *)brk_top;
	if (inc < 0) return (void *)-1;
	uintptr_t cur_end = __builtin_wasm_memory_size(0) * 65536;
	uintptr_t want = brk_top + (uintptr_t)inc;
	if (want > cur_end) {
		if (__builtin_wasm_memory_grow(0, (want - cur_end + 65535) / 65536) == (size_t)-1) return (void *)-1;
	}
	void *old = (void *)brk_top; brk_top = want; return old;
}
#define HAVE_MMAP 0
#define HAVE_MREMAP 0
#define MORECORE kw_morecore
#define MORECORE_CONTIGUOUS 1
#define MORECORE_CANNOT_TRIM 1
#define USE_LOCKS 0
#define LACKS_TIME_H 1
#define LACKS_SYS_MMAN_H 1
#define LACKS_SCHED_H 1
#define NO_MALLOC_STATS 1
#define malloc_getpagesize 65536
#define DEFAULT_GRANULARITY (1024 * 1024)
#define ABORT __builtin_trap()
#include "dlmalloc-2.8.6.c"
void *reallocarray(void *p, size_t n, size_t m) {
	if (m && n > SIZE_MAX / m) { errno = ENOMEM; return 0; }
	return realloc(p, n * m);
}
/* GIT_MALLOC_STATS=1: print dlmalloc footprint and in-use bytes at exit (stderr). */
__attribute__((constructor)) static void kw_stats_init(void);
static void kw_stats_print(void) {
	struct mallinfo mi = mallinfo();
	fprintf(stderr, "kwmalloc: max_footprint=%zu footprint=%zu inuse=%zu free=%zu\n",
		(size_t)malloc_max_footprint(), (size_t)malloc_footprint(), (size_t)mi.uordblks, (size_t)mi.fordblks);
}
static void kw_stats_init(void) { if (getenv("GIT_MALLOC_STATS")) atexit(kw_stats_print); }
