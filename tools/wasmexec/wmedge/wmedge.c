// wmedge <dir>: edges of the kwrun write mirror (KWWM). One line per case; must equal expected.txt (native and node:wasi).
// Build: zig cc -target wasm32-wasi -O2 -s wmedge.c -o wmedge.wasm. Run: KWWM=1 kwrun wmedge.wasm <dir> (1 MiB cap: case iv passes it).
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static char P[512];
static const char *p(const char *d, const char *n) { snprintf(P, sizeof P, "%s/%s", d, n); return P; }
static unsigned h(const unsigned char *b, long n) { unsigned x = 5381; for (long i = 0; i < n; i++) x = x * 33 + b[i]; return x; }
static int mk(const char *path) { unlink(path); return open(path, O_CREAT | O_EXCL | O_RDWR, 0644); }
int main(int argc, char **argv) {
	const char *d = argc > 1 ? argv[1] : "."; static unsigned char a[2 << 20], b[2 << 20]; long n;
	// (i) reopen by path, write through the second fd, pread through the first
	int f1 = mk(p(d, "t1")); memset(a, 'A', 4096); n = write(f1, a, 4096);
	int f2 = open(p(d, "t1"), O_RDWR); long w2 = pwrite(f2, "BBBB", 4, 10);
	memset(b, 0, 16); n = pread(f1, b, 16, 8);
	printf("i reopen: w1=4096 f2=%s w2=%ld pread=%ld bytes=%.16s\n", f2 >= 0 ? "ok" : "fail", w2, n, b);
	close(f2); close(f1);
	// (i') reopen with O_TRUNC: the first fd sees the empty file
	f1 = mk(p(d, "t1t")); n = write(f1, a, 4096); f2 = open(p(d, "t1t"), O_WRONLY | O_TRUNC); n = pread(f1, b, 16, 0);
	printf("i' reopen O_TRUNC: pread=%ld\n", n); close(f2); close(f1);
	// (ii) ftruncate then pread (shrink, then grow: the gap reads zeros)
	f1 = mk(p(d, "t2")); for (int i = 0; i < 8192; i++) a[i] = (unsigned char)(i * 7); n = write(f1, a, 8192);
	int t = ftruncate(f1, 100); n = pread(f1, b, 200, 0);
	long n2; t |= ftruncate(f1, 300); memset(b, 0xff, 400); n2 = pread(f1, b, 400, 0);
	printf("ii ftruncate: rc=%d shrink pread=%ld grow pread=%ld hash=%u b[150]=%d\n", t, n, n2, h(b, n2), b[150]);
	close(f1);
	// (iii) rename then pread; unlink then pread
	f1 = mk(p(d, "t3")); for (int i = 0; i < 5000; i++) a[i] = (unsigned char)(i * 13); n = write(f1, a, 5000);
	char p2[512]; snprintf(p2, sizeof p2, "%s/t3b", d); unlink(p2);
	int r = rename(p(d, "t3"), p2); n = pread(f1, b, 5000, 0);
	printf("iii rename: rc=%d pread=%ld hash=%u\n", r, n, h(b, n));
	r = unlink(p2); n = pread(f1, b, 5000, 0); printf("iii unlink: rc=%d pread=%ld hash=%u\n", r, n, h(b, n)); close(f1);
	// (iv) write past the cap (run with KWWM=1: 1 MiB), pread before and after the cap
	f1 = mk(p(d, "t4")); long tot = 0;
	for (int i = 0; i < (3 << 19); i++) a[i] = (unsigned char)(i * 31 + (i >> 12));
	for (long o = 0; o < (3 << 19); o += 65536) tot += write(f1, a + o, 65536);
	long q1 = pread(f1, b, 4096, 1000); unsigned h1 = h(b, q1);
	long q2 = pread(f1, b, 4096, (3 << 19) - 5000); unsigned h2 = h(b, q2);
	long q3 = pwrite(f1, "ZZ", 2, 2000); long q4 = pread(f1, b, 8, 1998);
	printf("iv cap: wrote=%ld pread@1000=%ld/%u pread@end=%ld/%u pwrite=%ld after=%ld/%u\n", tot, q1, h1, q2, h2, q3, q4, h(b, q4));
	close(f1);
	// (v) below the cap: pwrite into the middle, then pread spans old and new
	f1 = mk(p(d, "t5")); n = write(f1, a, 20000); n = pwrite(f1, "XYZ", 3, 19999); n = pread(f1, b, 100, 19990);
	printf("v pwrite extend: pread=%ld hash=%u\n", n, h(b, n)); close(f1);
	for (const char *x = "t1\0t1t\0t2\0t4\0t5\0"; *x; x += strlen(x) + 1) unlink(p(d, x));
	return 0;
}
