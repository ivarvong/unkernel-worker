/* Instruction-mix microbenchmarks for the no-JIT aarch64 interpreter.
 * Build: gcc -O2 -fno-tree-vectorize -fno-unroll-loops -o micro micro.c
 * Usage: ./micro NAME
 * Prints: name checksum wall_ns
 */
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>

static uint64_t ns_now(void) {
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (uint64_t)t.tv_sec * 1000000000ull + (uint64_t)t.tv_nsec;
}

static uint64_t prng(uint64_t *s) {
	*s = *s * 1664525u + 1013904223u;
	return *s;
}

/* Tight integer LCG + add/xor. Volatile sink prevents DCE. */
static uint64_t bench_int(void) {
	const uint64_t n = 80000000ull;
	uint64_t s = 1, a = 0;
	for (uint64_t i = 0; i < n; i++) {
		s = s * 1664525u + 1013904223u;
		a += s ^ (s >> 17);
	}
	return a ^ s ^ n;
}

/* libc memcpy of a 4 MiB buffer, many rounds. */
static uint64_t bench_memcpy(void) {
	const size_t bytes = 4u << 20;
	const int rounds = 64;
	char *a = malloc(bytes), *b = malloc(bytes);
	if (!a || !b) return 0;
	memset(a, 0x5a, bytes);
	memset(b, 0, bytes);
	for (int r = 0; r < rounds; r++) memcpy(b, a, bytes);
	uint64_t sum = 0;
	for (size_t i = 0; i < bytes; i += 64) sum += (unsigned char)b[i];
	free(a); free(b);
	return sum ^ (uint64_t)rounds ^ bytes;
}

/* Word-by-word copy (no libc/SIMD memcpy). */
static uint64_t bench_copy_words(void) {
	const size_t n = (4u << 20) / sizeof(uint64_t);
	const int rounds = 32;
	uint64_t *a = malloc(n * 8), *b = malloc(n * 8);
	if (!a || !b) return 0;
	for (size_t i = 0; i < n; i++) a[i] = i * 0x9e3779b97f4a7c15ull;
	for (int r = 0; r < rounds; r++)
		for (size_t i = 0; i < n; i++) b[i] = a[i];
	uint64_t sum = 0;
	for (size_t i = 0; i < n; i += 8) sum += b[i];
	free(a); free(b);
	return sum ^ (uint64_t)rounds ^ n;
}

/* Random pointer chase through 1M nodes (TLB + data cache pressure). */
static uint64_t bench_chase(void) {
	const size_t n = 1u << 20;
	const uint64_t steps = 8u << 20;
	uint32_t *next = malloc(n * 4);
	if (!next) return 0;
	for (size_t i = 0; i < n; i++) next[i] = (uint32_t)((i + 1) % n);
	/* Fisher-Yates so the walk is not a linear scan. */
	uint64_t s = 1;
	for (size_t i = n - 1; i > 0; i--) {
		size_t j = (size_t)(prng(&s) % (i + 1));
		uint32_t t = next[i]; next[i] = next[j]; next[j] = t;
	}
	uint32_t x = 0;
	for (uint64_t i = 0; i < steps; i++) x = next[x];
	uint64_t out = x ^ steps ^ n;
	free(next);
	return out;
}

/* Scalar FP multiply-add. */
static uint64_t bench_fp(void) {
	const uint64_t n = 40000000ull;
	double x = 1.0, y = 0.5;
	for (uint64_t i = 0; i < n; i++) {
		x = x * 1.0000001 + y;
		y = y * 0.9999999 + 0.00000001 * x;
	}
	/* fold into an integer checksum */
	union { double d; uint64_t u; } u = { .d = x + y };
	return u.u ^ n;
}

/* Many cheap syscalls (getppid). */
/* Many cheap syscalls: write(fd, "", 0) to /dev/null. Checksum is stable. */
static uint64_t bench_syscall(void) {
	const int n = 200000;
	int fd = open("/dev/null", O_WRONLY);
	if (fd < 0) return 0;
	int ok = 0;
	for (int i = 0; i < n; i++) if (write(fd, "", 0) == 0) ok++;
	close(fd);
	return (uint64_t)ok ^ (uint64_t)n;
}

static struct { const char *name; uint64_t (*fn)(void); } tabs[] = {
	{ "int", bench_int },
	{ "memcpy", bench_memcpy },
	{ "copy_words", bench_copy_words },
	{ "chase", bench_chase },
	{ "fp", bench_fp },
	{ "syscall", bench_syscall },
};

int main(int argc, char **argv) {
	const char *want = argc > 1 ? argv[1] : "all";
	int found = 0;
	for (size_t i = 0; i < sizeof(tabs) / sizeof(tabs[0]); i++) {
		if (strcmp(want, "all") && strcmp(want, tabs[i].name)) continue;
		found = 1;
		uint64_t t0 = ns_now();
		uint64_t ck = tabs[i].fn();
		uint64_t t1 = ns_now();
		printf("%s checksum=%llu wall_ns=%llu\n", tabs[i].name,
			(unsigned long long)ck, (unsigned long long)(t1 - t0));
		fflush(stdout);
	}
	if (!found) { fprintf(stderr, "unknown bench %s\n", want); return 2; }
	return 0;
}
