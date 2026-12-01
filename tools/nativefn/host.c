/* SPDX-License-Identifier: GPL-2.0-only (built with git's diff-delta.c; kw_window mirrors git's try_delta) */
/*
 * Host side of the guest git's native functions (see README.md in this directory).
 * Built to wasm32 by build-host.sh together with git v2.54.1's diff-delta.c and sha1dc/,
 * and zlib 1.3.2. Every function here is a thin wrapper over that code, so the host
 * computes the same bytes the guest would.
 */
#include "git-compat-util.h"
#include "delta.h"
#include "sha1dc/sha1.h"
#include "zlib.h"

static unsigned long outsz, zout;

void *kw_malloc(unsigned long n) { return malloc(n); }
void kw_free(void *p) { free(p); }

/* diff-delta.c */
void *kw_index(void *buf, unsigned long n) { return create_delta_index(buf, n); }
void kw_free_index(void *i) { free_delta_index(i); }
void *kw_delta(void *i, void *t, unsigned long n, unsigned long max) { outsz = 0; return create_delta(i, t, n, &outsz, max); }
unsigned long kw_outsz(void) { return outsz; }

/* Mirrors do_compress (builtin/pack-objects.c): one-shot deflate at `level`. */
void *kw_deflate(int level, void *in, unsigned long n)
{
	z_stream s;
	unsigned long max;
	void *out;
	memset(&s, 0, sizeof(s));
	if (deflateInit(&s, level) != Z_OK)
		return 0;
	max = deflateBound(&s, n);
	out = malloc(max);
	if (!out) {
		deflateEnd(&s);
		return 0;
	}
	s.next_in = in; s.avail_in = n; s.next_out = out; s.avail_out = max;
	while (deflate(&s, Z_FINISH) == Z_OK)
		;
	zout = s.total_out;
	deflateEnd(&s);
	return out;
}
unsigned long kw_zout(void) { return zout; }

/* One-shot inflate of `n` bytes into exactly `size` bytes. Returns out (malloc'd) or 0; kw_zout() = bytes consumed. */
void *kw_inflate(void *in, unsigned long n, unsigned long size)
{
	z_stream s;
	void *out = malloc(size + 1);
	int st;
	memset(&s, 0, sizeof(s));
	if (!out || inflateInit(&s) != Z_OK) {
		free(out);
		return 0;
	}
	s.next_in = in; s.avail_in = n; s.next_out = out; s.avail_out = size + 1;
	st = inflate(&s, Z_FINISH);
	zout = s.total_in;
	inflateEnd(&s);
	if (st != Z_STREAM_END || s.total_out != size) {
		free(out);
		return 0;
	}
	return out;
}

/*
 * kw_window: find_deltas' inner loop for one target (try_delta's dynamic decisions, in order),
 * over candidates the guest already filtered on the static checks (type, reuse, depth, size/32, island).
 * cand: n x { u32 index_ptr, u32 depth, u64 size }. st in/out: { u32 has_delta, u32 trg_depth, u64 delta_size }.
 * Returns the chosen candidate or -1; the delta is kw_wout()/kw_outsz().
 */
struct kw_cand { uint32_t index, depth; uint64_t size; };
struct kw_state { uint32_t has_delta, trg_depth; uint64_t delta_size; };
static void *wout;
void *kw_wout(void) { return wout; }
int kw_window(void *trg, unsigned long trg_size_l, uint32_t n, struct kw_cand *c, uint32_t max_depth, struct kw_state *st)
{
	uint64_t trg_size = trg_size_l;
	int best = -1;
	uint32_t i;
	wout = 0;
	for (i = 0; i < n; i++) {
		uint64_t max_size, src_size, sizediff;
		unsigned ref_depth;
		unsigned long dsz = 0;
		void *d;
		if (!st->has_delta) {
			max_size = trg_size / 2 - 20;
			ref_depth = 1;
		} else {
			max_size = st->delta_size;
			ref_depth = st->trg_depth;
		}
		max_size = max_size * (uint32_t)(max_depth - c[i].depth) / (uint32_t)(max_depth - ref_depth + 1);
		if (max_size == 0)
			continue;
		src_size = c[i].size;
		sizediff = src_size < trg_size ? trg_size - src_size : 0;
		if (sizediff >= max_size)
			continue;
		if (trg_size < src_size / 32)
			continue;
		if (!c[i].index)
			continue;
		d = create_delta((void *)(uintptr_t)c[i].index, trg, trg_size_l, &dsz,
				 max_size > 0xffffffffULL ? 0xffffffffUL : (unsigned long)max_size);
		if (!d)
			continue;
		if (st->has_delta && dsz == st->delta_size && c[i].depth + 1 >= st->trg_depth) {
			free(d);
			continue;
		}
		free(wout);
		wout = d;
		outsz = dsz;
		st->has_delta = 1;
		st->delta_size = dsz;
		st->trg_depth = c[i].depth + 1;
		best = i;
	}
	return best;
}

/*
 * Collision-detecting SHA-1 (git's sha1dc), stateless: the guest sends the part of its SHA1_CTX
 * that survives between updates, the host runs SHA1DCUpdate on it and returns it. Same layout
 * in the guest (kw-native.c). found_collision travels back, so git's own SHA1DCFinal check fires.
 */
struct kw_sha1_state {
	uint64_t total;
	uint32_t ihv[5];
	uint32_t found_collision, safe_hash, detect_coll, ubc_check, reduced_round_coll;
	unsigned char buffer[64];
};
_Static_assert(sizeof(struct kw_sha1_state) == 112, "kw_sha1_state layout");

static void kw_sha1_load(SHA1_CTX *c, const struct kw_sha1_state *s)
{
	SHA1DCInit(c);
	c->total = s->total;
	memcpy(c->ihv, s->ihv, sizeof(c->ihv));
	memcpy(c->buffer, s->buffer, sizeof(c->buffer));
	c->found_collision = s->found_collision;
	c->safe_hash = s->safe_hash;
	c->detect_coll = s->detect_coll;
	c->ubc_check = s->ubc_check;
	c->reduced_round_coll = s->reduced_round_coll;
	c->callback = NULL;
}

static void kw_sha1_store(struct kw_sha1_state *s, const SHA1_CTX *c)
{
	s->total = c->total;
	memcpy(s->ihv, c->ihv, sizeof(s->ihv));
	memcpy(s->buffer, c->buffer, sizeof(s->buffer));
	s->found_collision = c->found_collision;
	s->safe_hash = c->safe_hash;
	s->detect_coll = c->detect_coll;
	s->ubc_check = c->ubc_check;
	s->reduced_round_coll = c->reduced_round_coll;
}

static SHA1_CTX sha1ctx;
void kw_sha1(struct kw_sha1_state *s, const void *data, unsigned long n)
{
	kw_sha1_load(&sha1ctx, s);
	SHA1DCUpdate(&sha1ctx, data, n);
	kw_sha1_store(s, &sha1ctx);
}

/* Test hook (check.mjs): SHA1DCInit with git's safe_hash=0, and SHA1DCFinal. Returns found_collision. */
void kw_sha1_init(struct kw_sha1_state *s)
{
	SHA1DCInit(&sha1ctx);
	SHA1DCSetSafeHash(&sha1ctx, 0);
	kw_sha1_store(s, &sha1ctx);
}
int kw_sha1_final(struct kw_sha1_state *s, unsigned char out[20])
{
	kw_sha1_load(&sha1ctx, s);
	return SHA1DCFinal(out, &sha1ctx);
}

unsigned long kw_crc32(unsigned long crc, const void *data, unsigned long n) { return crc32(crc, data, n); }

/*
 * sizeof_delta_index() as the 64-bit guest would report it for the same index: the guest feeds it to
 * pack.windowMemory accounting, so it must match the guest's own create_delta_index(). The wasm32
 * struct delta_index is { u32 memsize, src_buf, src_size, hash_mask; ptr hash[] } with 4-byte pointers
 * and 8-byte index_entry; on aarch64 the header is 32 bytes, pointers 8 and index_entry 16.
 */
unsigned long kw_index_memsize64(void *i)
{
	const uint32_t *w = i;
	unsigned long hsize = (unsigned long)w[3] + 1, entries = (w[0] - 16 - 4 * (hsize + 1)) / 8;
	return 32 + 8 * (hsize + 1) + 16 * entries;
}
