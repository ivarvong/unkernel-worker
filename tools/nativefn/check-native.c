/* SPDX-License-Identifier: MIT */
/*
 * Native reference for check.mjs: the same calls as the wasm module, natively compiled.
 * stdin: `git cat-file --batch-all-objects --batch` output. stdout: one line per object,
 * "<oid> <sha1> <crc32> <deflate fnv> <inflate ok> <delta-vs-previous fnv>", then a collision line per extra file.
 * Usage: check [file-to-hash ...] < batch
 */
#include <stdio.h>
#include "git-compat-util.h"
#include "sha1dc/sha1.h"
struct kw_sha1_state { uint64_t total; uint32_t ihv[5]; uint32_t f[5]; unsigned char buffer[64]; };
void *kw_index(void *buf, unsigned long n);
void kw_free_index(void *i);
void *kw_delta(void *i, void *t, unsigned long n, unsigned long max);
unsigned long kw_outsz(void);
void *kw_deflate(int level, void *in, unsigned long n);
unsigned long kw_zout(void);
void *kw_inflate(void *in, unsigned long n, unsigned long size);
void kw_sha1(struct kw_sha1_state *s, const void *data, unsigned long n);
void kw_sha1_init(struct kw_sha1_state *s);
int kw_sha1_final(struct kw_sha1_state *s, unsigned char out[20]);
unsigned long kw_crc32(unsigned long crc, const void *data, unsigned long n);

static uint32_t fnv(const unsigned char *p, unsigned long n)
{
	uint32_t h = 2166136261u;
	while (n--) { h ^= *p++; h *= 16777619u; }
	return h;
}

/* SHA-1 of buf in 64 KiB updates through the stateless state, as the guest sends them. */
static int sha1(const unsigned char *hdr, unsigned long hn, const unsigned char *p, unsigned long n, char hex[41])
{
	struct kw_sha1_state s;
	unsigned char h[20];
	int i, coll;
	kw_sha1_init(&s);
	if (hn)
		kw_sha1(&s, hdr, hn);
	while (n) {
		unsigned long k = n > 65536 ? 65536 : n;
		kw_sha1(&s, p, k);
		p += k; n -= k;
	}
	coll = kw_sha1_final(&s, h);
	for (i = 0; i < 20; i++) sprintf(hex + 2 * i, "%02x", h[i]);
	return coll;
}

int main(int argc, char **argv)
{
	char line[256], oid[64], type[16], hex[41];
	unsigned long size;
	unsigned char *prev = NULL;
	unsigned long prevn = 0;
	char prevtype[16] = "";
	int i;
	while (fgets(line, sizeof(line), stdin)) {
		unsigned char *buf, hdr[64], *z, *u;
		unsigned long hn, zn;
		uint32_t dh = 0;
		if (sscanf(line, "%63s %15s %lu", oid, type, &size) != 3) return 1;
		buf = malloc(size + 1);
		if (fread(buf, 1, size + 1, stdin) != size + 1) return 1; /* content + '\n' */
		hn = sprintf((char *)hdr, "%s %lu", type, size) + 1;
		sha1(hdr, hn, buf, size, hex);
		z = kw_deflate(-1, buf, size); zn = kw_zout();
		u = kw_inflate(z, zn, size);
		if (prev && !strcmp(prevtype, type) && prevn) {
			void *ix = kw_index(prev, prevn), *d = ix ? kw_delta(ix, buf, size, 0) : NULL;
			dh = d ? fnv(d, kw_outsz()) : 0;
			free(d); kw_free_index(ix);
		}
		printf("%s %s %08lx %08x %d %08x\n", oid, hex, kw_crc32(0, buf, size), fnv(z, zn),
		       u && !memcmp(u, buf, size), dh);
		free(z); free(u); free(prev);
		prev = buf; prevn = size; strcpy(prevtype, type);
	}
	for (i = 1; i < argc; i++) {
		FILE *f = fopen(argv[i], "rb");
		static unsigned char b[1 << 20];
		unsigned long n = f ? fread(b, 1, sizeof(b), f) : 0;
		int coll = sha1(NULL, 0, b, n, hex);
		printf("file %lu %s collision=%d\n", n, hex, coll);
	}
	return 0;
}
