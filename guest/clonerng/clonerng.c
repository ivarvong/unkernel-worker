// SPDX-License-Identifier: MIT
// clonerng.so: LD_PRELOAD for processes that a warm image keeps running (docs/clone-rng.md).
// A restored clone shares the image's memory, including each process's userspace random state: OpenSSL's DRBG
// in Node.js, Python's ssl, curl and the openssl CLI is copied, so two clones return the same bytes until the
// DRBG reseeds (by its own interval, not on restore). The guest kernel reseeds its CRNG on every restore, so the
// fix is to not keep userspace state: every OpenSSL public/private random request is answered by getrandom(2).
// The program is not modified; the shim must be in the environment when the process starts (LD_PRELOAD).
// Build: zig cc -target aarch64-linux-musl -shared -fPIC -O2 -o clonerng.so clonerng.c
#include <errno.h>
#include <stddef.h>
#include <sys/random.h>

// Marker symbol: warm image creation checks /proc/<pid>/maps for this file (src/warm.ts).
const char clonerng_version[] = "clonerng 1";

static int fill(unsigned char *buf, size_t n) {
	while (n > 0) {
		ssize_t r = getrandom(buf, n, 0);
		if (r < 0) {
			if (errno == EINTR) continue;
			return 0;
		}
		buf += r;
		n -= (size_t)r;
	}
	return 1;
}

// OpenSSL 3 (libcrypto.so.3). Interposed through the dynamic linker; the library's own calls between its
// exported functions go through the PLT too, so TLS randoms and key generation reach these.
int RAND_bytes_ex(void *ctx, unsigned char *buf, size_t num, unsigned int strength) { (void)ctx; (void)strength; return fill(buf, num); }
int RAND_priv_bytes_ex(void *ctx, unsigned char *buf, size_t num, unsigned int strength) { (void)ctx; (void)strength; return fill(buf, num); }
int RAND_bytes(unsigned char *buf, int num) { return num < 0 ? 0 : fill(buf, (size_t)num); }
int RAND_priv_bytes(unsigned char *buf, int num) { return num < 0 ? 0 : fill(buf, (size_t)num); }
