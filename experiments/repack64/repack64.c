/* SPDX-License-Identifier: MIT */
/* repack64.c - bounded-memory streaming git repacker (pack v2 + idx v2).
 *
 *   repack64 plan     <packdir> <work>          phase 1: k-way merge of .idx files -> 256 bucket descriptor files
 *   repack64 bucket   <work> <from> <to>        phase 2: buckets [from,to) -> part + entry files (independent)
 *   repack64 assemble <work> <outdir>           phase 3: concat parts (SHA-1) + external-sort entries -> .pack/.idx
 *   repack64 all      <packdir> <work> <outdir> all three
 *   repack64 oomtest                            malloc 1 MiB until failure; prints how much we got
 *
 * Every buffer is bounded (see the L_* limits). Inputs: packs with .idx v2 only (no loose objects).
 */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <dirent.h>
#include <errno.h>
#include <time.h>
#include "zlib.h"

/* ---- limits (bytes unless noted) ---- */
#define NBUCKET 256
#define L_BIG (4u << 20)          /* objects > this are stream-copied, never held whole */
#define L_WINMEM (10u << 20)      /* delta window: data + index bytes */
#define L_WINDOW 10               /* delta window: objects */
#define L_DEPTH 50                /* max delta depth we create */
#define L_CACHE (4u << 20)        /* delta base cache bytes */
#define L_CHUNK 65536             /* descriptors sorted per chunk of a bucket (48 B each = 3 MiB) */
#define L_RUN 131072              /* idx entries per sort run (32 B each = 4 MiB) */
#define L_MAXRUNS 1024
#define L_MAXPACKS 256
#define L_CHAIN 10000             /* max source delta chain walked */
#define IOBUF (64u << 10)


/* ---- arena allocator: zig's wasi malloc rounds to powers of two (measured: 23 x 1 MiB from 64 MiB), so all
   large buffers come from one fixed arena with first-fit + coalescing. Exhaustion is fatal (fail closed). ---- */
#define ARENA_BYTES (44u << 20)
static uint8_t ARENA[ARENA_BYTES] __attribute__((aligned(16)));
typedef struct blk { size_t size; struct blk *next, *prev; size_t free_; } blk_t;   /* size incl header, 32 B header */
static blk_t *FREEL; static size_t A_USED, A_PEAK;
#define HDR sizeof(blk_t)
static blk_t *nextb(blk_t *b) { uint8_t *p = (uint8_t *)b + b->size; return p < ARENA + ARENA_BYTES ? (blk_t *)p : NULL; }
static void fl_rm(blk_t *b) { if (b->prev) b->prev->next = b->next; else FREEL = b->next; if (b->next) b->next->prev = b->prev; }
static void fl_add(blk_t *b) { b->free_ = 1; b->prev = NULL; b->next = FREEL; if (FREEL) FREEL->prev = b; FREEL = b; }
/* footer: last size_t of a free block = its size, so free() can find the previous block */
static void set_foot(blk_t *b) { *(size_t *)((uint8_t *)b + b->size - sizeof(size_t)) = b->size; }
static void a_init(void) { blk_t *b = (blk_t *)ARENA; b->size = ARENA_BYTES; fl_add(b); set_foot(b); }
static void *amalloc(size_t n) {
  size_t need = (n + HDR + sizeof(size_t) + 15) & ~(size_t)15; if (need < 64) need = 64;
  for (blk_t *b = FREEL; b; b = b->next) {
    if (b->size < need) continue;
    fl_rm(b);
    if (b->size - need >= 64) { blk_t *r = (blk_t *)((uint8_t *)b + need); r->size = b->size - need; fl_add(r); set_foot(r); b->size = need; }
    b->free_ = 0; *(size_t *)((uint8_t *)b + b->size - sizeof(size_t)) = b->size | 1; A_USED += b->size; if (A_USED > A_PEAK) A_PEAK = A_USED;
    return (uint8_t *)b + HDR;
  }
  return NULL;
}
static void afree(void *p) {
  if (!p) return;
  blk_t *b = (blk_t *)((uint8_t *)p - HDR); A_USED -= b->size;
  blk_t *n = nextb(b); if (n && n->free_) { fl_rm(n); b->size += n->size; }
  if ((uint8_t *)b > ARENA) { size_t ps = *(size_t *)((uint8_t *)b - sizeof(size_t)); blk_t *pb = (blk_t *)((uint8_t *)b - (ps & ~(size_t)1));
    if (!(ps & 1) && pb->free_ && pb->size == ps) { fl_rm(pb); pb->size += b->size; b = pb; } }
  fl_add(b); set_foot(b);
}

static void die(const char *m) { fprintf(stderr, "repack64: fatal: %s (errno %d)\n", m, errno); exit(2); }
static void *xmalloc(size_t n) { void *p = amalloc(n ? n : 1); if (!p) { fprintf(stderr, "repack64: OOM malloc(%zu) arena used %zu peak %zu\n", n, A_USED, A_PEAK); exit(3); } return p; }
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }

/* ---------------- SHA-1 ---------------- */
typedef struct { uint32_t h[5]; uint64_t n; uint8_t b[64]; uint32_t bl; } sha1_t;
#define ROL(x, c) (((x) << (c)) | ((x) >> (32 - (c))))
static void sha1_blk(sha1_t *s, const uint8_t *p) {
  uint32_t w[80], a, b, c, d, e, t; int i;
  for (i = 0; i < 16; i++) w[i] = (uint32_t)p[4*i] << 24 | (uint32_t)p[4*i+1] << 16 | (uint32_t)p[4*i+2] << 8 | p[4*i+3];
  for (; i < 80; i++) w[i] = ROL(w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16], 1);
  a = s->h[0]; b = s->h[1]; c = s->h[2]; d = s->h[3]; e = s->h[4];
  for (i = 0; i < 80; i++) {
    uint32_t f, k;
    if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
    else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
    else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
    else { f = b ^ c ^ d; k = 0xCA62C1D6; }
    t = ROL(a, 5) + f + e + k + w[i]; e = d; d = c; c = ROL(b, 30); b = a; a = t;
  }
  s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d; s->h[4] += e;
}
static void sha1_init(sha1_t *s) { s->h[0]=0x67452301; s->h[1]=0xEFCDAB89; s->h[2]=0x98BADCFE; s->h[3]=0x10325476; s->h[4]=0xC3D2E1F0; s->n=0; s->bl=0; }
static void sha1_upd(sha1_t *s, const void *vp, size_t n) {
  const uint8_t *p = vp; s->n += n;
  if (s->bl) { while (n && s->bl < 64) { s->b[s->bl++] = *p++; n--; } if (s->bl == 64) { sha1_blk(s, s->b); s->bl = 0; } }
  while (n >= 64) { sha1_blk(s, p); p += 64; n -= 64; }
  while (n) { s->b[s->bl++] = *p++; n--; }
}
static void sha1_fin(sha1_t *s, uint8_t out[20]) {
  uint64_t bits = s->n * 8; uint8_t pad = 0x80, z = 0, L[8]; int i;
  sha1_upd(s, &pad, 1); while (s->bl != 56) sha1_upd(s, &z, 1);
  for (i = 0; i < 8; i++) L[i] = (uint8_t)(bits >> (56 - 8*i));
  sha1_upd(s, L, 8);
  for (i = 0; i < 5; i++) { out[4*i] = s->h[i] >> 24; out[4*i+1] = s->h[i] >> 16; out[4*i+2] = s->h[i] >> 8; out[4*i+3] = s->h[i]; }
}
static void hex(const uint8_t *o, char *s) { static const char *x = "0123456789abcdef"; for (int i = 0; i < 20; i++) { s[2*i] = x[o[i]>>4]; s[2*i+1] = x[o[i]&15]; } s[40] = 0; }

/* ---------------- I/O ---------------- */
/* REPACK64_BLKSIM=1 (native diagnostics only): count misses of an LRU of 176 x 256 KiB blocks over source pack/idx
   reads, the same shape as the Worker's 44 MiB block cache, so block fetches can be predicted locally. */
#define SIM_MAXN 1024
static int SIM, SIM_N = 176, SIM_SH = 18; static uint64_t SIM_K[SIM_MAXN], SIM_T[SIM_MAXN], SIM_CLK, SIM_MISS, SIM_READS; static int SIM_FD[1024];
static void sim(int fd, size_t n, uint64_t off) {
  if (!SIM || fd < 0 || fd >= 1024 || !SIM_FD[fd] || !n) return;
  SIM_READS++;
  for (uint64_t b = off >> SIM_SH; b <= (off + n - 1) >> SIM_SH; b++) {
    uint64_t k = (uint64_t)(fd + 1) << 40 | b; int lo = 0, hit = -1;
    for (int i = 0; i < SIM_N; i++) { if (SIM_K[i] == k) { hit = i; break; } if (SIM_T[i] < SIM_T[lo]) lo = i; }
    if (hit < 0) { SIM_MISS++; hit = lo; SIM_K[hit] = k; }
    SIM_T[hit] = ++SIM_CLK;
  }
}
static void xpread(int fd, void *b, size_t n, uint64_t off) {
  sim(fd, n, off);
  uint8_t *p = b; while (n) { ssize_t r = pread(fd, p, n, (off_t)off); if (r <= 0) die("pread"); p += r; n -= r; off += r; }
}
static size_t xpread_some(int fd, void *b, size_t n, uint64_t off) {
  sim(fd, n, off);
  ssize_t r = pread(fd, b, n, (off_t)off); if (r < 0) die("pread"); return (size_t)r;
}
typedef struct { int fd; uint8_t *buf; size_t len; uint64_t off; sha1_t *sha; } wr_t;   /* buffered writer */
static void wr_open(wr_t *w, const char *path, sha1_t *sha) {
  w->fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644); if (w->fd < 0) { fprintf(stderr, "%s\n", path); die("open w"); }
  w->buf = xmalloc(IOBUF * 4); w->len = 0; w->off = 0; w->sha = sha;
}
static void wr_flush(wr_t *w) {
  uint8_t *p = w->buf; size_t n = w->len;
  while (n) { ssize_t r = write(w->fd, p, n); if (r <= 0) die("write"); p += r; n -= r; }
  w->len = 0;
}
static void wr(wr_t *w, const void *vp, size_t n) {
  const uint8_t *p = vp;
  if (w->sha) sha1_upd(w->sha, p, n);
  w->off += n;
  while (n) { size_t c = IOBUF * 4 - w->len; if (c > n) c = n; memcpy(w->buf + w->len, p, c); w->len += c; p += c; n -= c; if (w->len == IOBUF * 4) wr_flush(w); }
}
static void wr_close(wr_t *w) { wr_flush(w); if (close(w->fd)) die("close"); afree(w->buf); }
typedef struct { int fd; uint8_t *buf; size_t cap, len, pos; uint64_t off, end; } rd_t;     /* buffered reader over [off,end) */
static void rd_init(rd_t *r, int fd, uint64_t off, uint64_t end, size_t bufsz) { r->fd = fd; r->buf = xmalloc(bufsz); r->cap = bufsz; r->len = 0; r->pos = 0; r->off = off; r->end = end; }
static int rd(rd_t *r, void *vp, size_t n) {   /* 1 = ok, 0 = eof */
  uint8_t *p = vp;
  while (n) {
    if (r->pos == r->len) {
      if (r->off >= r->end) return 0;
      size_t want = r->cap; if (want > r->end - r->off) want = (size_t)(r->end - r->off);
      xpread(r->fd, r->buf, want, r->off); r->off += want; r->pos = 0; r->len = want;
    }
    size_t c = r->len - r->pos; if (c > n) c = n; memcpy(p, r->buf + r->pos, c); r->pos += c; p += c; n -= c;
  }
  return 1;
}
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static void put32(uint8_t *p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }
static int64_t fsize(int fd) { off_t e = lseek(fd, 0, SEEK_END); if (e < 0) die("lseek"); return e; }

/* ---------------- source packs ---------------- */
typedef struct { int pfd, ifd; uint32_t n; uint64_t psize; char name[64]; } src_t;
static src_t P[L_MAXPACKS]; static int NP;

static void open_pack(const char *dir, const char *line) {
    if (NP >= L_MAXPACKS) die("too many packs");
    char path[4200]; src_t *s = &P[NP];
    snprintf(s->name, sizeof s->name, "%s", line);
    snprintf(path, sizeof path, "%s/%s.idx", dir, line); s->ifd = open(path, O_RDONLY); if (s->ifd < 0) die("open idx");
    snprintf(path, sizeof path, "%s/%s.pack", dir, line); s->pfd = open(path, O_RDONLY); if (s->pfd < 0) die("open pack");
    uint8_t h[12]; xpread(s->ifd, h, 8, 0);
    if (memcmp(h, "\377tOc", 4) || be32(h + 4) != 2) die("idx not v2");
    xpread(s->ifd, h, 4, 8 + 255 * 4); s->n = be32(h);
    xpread(s->pfd, h, 12, 0);
    if (memcmp(h, "PACK", 4) || be32(h + 4) != 2 || be32(h + 8) != s->n) die("pack header / count mismatch");
    s->psize = (uint64_t)fsize(s->pfd);
    if (s->pfd < 1024) SIM_FD[s->pfd] = 1;
    if (s->ifd < 1024) SIM_FD[s->ifd] = 1;
    NP++;
}
static void open_packs(const char *dir, const char *listfile) {
  /* listfile (written by plan, read by others) fixes the pack ids */
  char line[4096]; FILE *lf = fopen(listfile, "r"); if (!lf) die("pack list");
  NP = 0;
  while (fgets(line, sizeof line, lf)) {
    size_t l = strlen(line); if (l && line[l-1] == '\n') line[--l] = 0; if (!l) continue;
    open_pack(dir, line);
  }
  fclose(lf);
}
static uint64_t idx_off(src_t *s, uint32_t i) {
  uint8_t b[8]; xpread(s->ifd, b, 4, 8 + 1024 + 24ull * s->n + 4ull * i);
  uint32_t o = be32(b); if (!(o & 0x80000000u)) return o;
  xpread(s->ifd, b, 8, 8 + 1024 + 28ull * s->n + 8ull * (o & 0x7fffffffu));
  return (uint64_t)be32(b) << 32 | be32(b + 4);
}
static int find_oid(const uint8_t *oid, int *pk, uint64_t *off) {    /* binary search all idx files */
  for (int k = 0; k < NP; k++) {
    src_t *s = &P[k]; uint8_t b[20]; uint32_t lo = 0, hi;
    xpread(s->ifd, b, 4, 8 + 4 * oid[0]); hi = be32(b);
    if (oid[0]) { xpread(s->ifd, b, 4, 8 + 4 * (oid[0] - 1)); lo = be32(b); }
    while (lo < hi) {
      uint32_t m = lo + (hi - lo) / 2; xpread(s->ifd, b, 20, 8 + 1024 + 20ull * m);
      int c = memcmp(b, oid, 20);
      if (!c) { *pk = k; *off = idx_off(s, m); return 1; }
      if (c < 0) lo = m + 1; else hi = m;
    }
  }
  fprintf(stderr, "arena: peak %.2f MiB of %u MiB\n", A_PEAK / 1048576.0, ARENA_BYTES >> 20);
  return 0;
}
static int oid_at(int pk, uint64_t off, uint8_t *oid) {   /* linear scan; used only for big source deltas */
  src_t *s = &P[pk];
  for (uint32_t i = 0; i < s->n; i++) if (idx_off(s, i) == off) { xpread(s->ifd, oid, 20, 8 + 1024 + 20ull * i); return 1; }
  fprintf(stderr, "arena: peak %.2f MiB of %u MiB\n", A_PEAK / 1048576.0, ARENA_BYTES >> 20);
  return 0;
}

/* entry header at off: type (1-4,6,7), size, data offset, base */
typedef struct { int type; uint64_t size, data; uint64_t base_off; uint8_t base_oid[20]; } hdr_t;
static void read_hdr(int pk, uint64_t off, hdr_t *h) {
  uint8_t b[64]; size_t n = xpread_some(P[pk].pfd, b, sizeof b, off), i = 0;
  if (n < 2) die("short entry");
  uint8_t c = b[i++]; h->type = (c >> 4) & 7; h->size = c & 15; int sh = 4;
  while (c & 0x80) { if (i >= n || sh > 60) die("bad hdr"); c = b[i++]; h->size |= (uint64_t)(c & 0x7f) << sh; sh += 7; }
  if (h->type == 6) {
    c = b[i++]; uint64_t o = c & 127;
    while (c & 128) { if (i >= n) die("bad ofs"); o += 1; c = b[i++]; o = (o << 7) + (c & 127); }
    if (o > off) die("ofs before pack start");
    h->base_off = off - o;
  } else if (h->type == 7) { if (i + 20 > n) die("short ref"); memcpy(h->base_oid, b + i, 20); i += 20; }
  else if (h->type < 1 || h->type > 4) die("bad type");
  h->data = off + i;
}

/* inflate exactly `size` bytes starting at file pos into out (out != NULL) or just the first `size` bytes */
static z_stream ZI; static uint8_t *ZIN;
static void inflate_at(int pk, uint64_t pos, uint8_t *out, uint64_t size, int partial) {
  if (inflateReset(&ZI) != Z_OK) die("inflateReset");
  ZI.next_out = out; ZI.avail_out = (uInt)size;
  for (;;) {
    size_t n = xpread_some(P[pk].pfd, ZIN, IOBUF, pos); if (!n) die("eof in zlib");
    pos += n; ZI.next_in = ZIN; ZI.avail_in = (uInt)n;
    int r = inflate(&ZI, Z_NO_FLUSH);
    if (r == Z_STREAM_END) { if (ZI.avail_out) die("short object"); return; }
    if (partial && ZI.avail_out == 0) return;
    if (r == Z_BUF_ERROR && ZI.avail_out == 0) die("object larger than header");
    if (r != Z_OK) die("inflate");
  }
}
static uint64_t delta_hdr(const uint8_t **p, const uint8_t *e) {
  uint64_t v = 0; int sh = 0; uint8_t c;
  do { if (*p >= e) die("delta hdr"); c = *(*p)++; v |= (uint64_t)(c & 127) << sh; sh += 7; } while (c & 128);
  return v;
}

/* ---- type/root memo: (pack,off) -> real type, root key, depth ---- */
#define MEMO (1 << 16)
typedef struct { uint64_t key; uint64_t root; uint32_t depth; uint8_t type; } memo_t;
static memo_t *MEMOT;
static uint64_t K(int pk, uint64_t off) { return (uint64_t)(pk + 1) << 48 | off; }
static void resolve_type(int pk, uint64_t off, int *type, uint64_t *root, uint32_t *depth) {
  uint64_t keys[64]; int nk = 0; uint32_t d = 0; hdr_t h;
  for (;;) {
    uint64_t k = K(pk, off); memo_t *m = &MEMOT[(k * 0x9E3779B97F4A7C15ull) >> 48];
    if (m->key == k) { *type = m->type; *root = m->root; d += m->depth; break; }
    if (nk < 64) keys[nk++] = k;
    read_hdr(pk, off, &h);
    if (h.type < 5) { *type = h.type; *root = k; break; }
    if (++d > L_CHAIN) die("source chain too deep");
    if (h.type == 6) off = h.base_off;
    else if (!find_oid(h.base_oid, &pk, &off)) die("REF_DELTA base not in any pack (thin pack?)");
  }
  *depth = d;
  for (int i = 0; i < nk; i++) { memo_t *m = &MEMOT[(keys[i] * 0x9E3779B97F4A7C15ull) >> 48]; m->key = keys[i]; m->root = *root; m->type = *type; m->depth = d - i; }
}

/* ---------------- phase 1: plan ---------------- */
/* nh = git's pack_name_hash of the object's tree-entry name (0: no name seen, e.g. commits, root trees) */
typedef struct { uint8_t oid[20]; uint16_t pack; uint8_t type, kind; uint64_t off, size, root; uint32_t nh, pad; } desc_t;  /* 56 B */
/* Named objects: bucket = type x top 6 bits of nh, so each bucket is a contiguous range of git's (type, nh) sort order.
   Unnamed objects (nh 0): by source delta-chain root, as before. */
static int bucket_of(const desc_t *d) {
  uint64_t h = d->root * 0x9E3779B97F4A7C15ull;
  return ((d->type - 1) & 3) * 64 + (int)(d->nh ? d->nh >> 26 : h >> 58);
}
/* Hot-bucket split: the next 14 bits below the bucket's 6 (git's (nh) order is kept within each sub-range; unnamed
   objects by chain-root hash). One bucket of .js blobs shares the top bits of nh (last chars of the basename). */
#define FINE_BITS 14
#define L_PARTS 1024              /* bucket parts (whole buckets + subs of split ones) assemble accepts */
static uint32_t fine_of(const desc_t *d) {
  uint64_t h = d->root * 0x9E3779B97F4A7C15ull;
  return d->nh ? (d->nh >> 12) & ((1u << FINE_BITS) - 1) : (uint32_t)(h >> 44) & ((1u << FINE_BITS) - 1);
}
/* delta-search work of an object, for splitting and scheduling (bytes, objects > L_BIG are raw copies) */
static uint64_t weight_of(const desc_t *d) { return (d->size < L_BIG ? d->size : 4096) + 512; }

/* ---- name hashes: every tree entry -> (oid, pack_name_hash(name)) spilled to sorted runs, merge-joined in plan ---- */
typedef struct { uint8_t oid[20]; uint32_t nh; } nt_t;   /* 24 B */
#define L_NRUN 131072                                    /* tuples per run (3 MiB) */
static char NHTAG[16] = "nh";   /* name-hash run prefix (plan-scan: s<k>.nh) */
static nt_t *NT; static size_t NTN; static int NTRUNS; static uint64_t N_TREES, N_TREES_BIG, N_ENTS;
/* git pack-objects.h pack_name_hash: skip whitespace, hash = (hash >> 2) + (c << 24); only the last 16 chars survive.
   We hash the entry name (basename), not the full path: no reachability walk, so no parent path (O(1) RAM). */
static uint32_t name_hash(const uint8_t *s, size_t n) {
  uint32_t h = 0;
  for (size_t i = 0; i < n; i++) { uint32_t c = s[i]; if (c == ' ' || c == '\t' || c == '\n' || c == '\r') continue; h = (h >> 2) + (c << 24); }
  return h;
}
static int cmpnt(const void *a, const void *b) {
  int c = memcmp(a, b, 20); if (c) return c;
  uint32_t x = ((const nt_t *)a)->nh, y = ((const nt_t *)b)->nh; return x < y ? -1 : x > y;
}
/* Sort the buffer and keep one tuple per oid, the lowest nh: the join takes the lowest nh per oid, so this is exact.
   Tree entries repeat across versions (git/git 2026-12-04: 60.2M entries, 425k objects), so a buffer that is at most
   half full after dedupe stays in memory instead of becoming a run. final = 1 always writes. */
static void nt_flush(const char *work, int final) {
  if (!NTN) return;
  qsort(NT, NTN, sizeof(nt_t), cmpnt);
  size_t u = 0; for (size_t i = 0; i < NTN; i++) if (!u || memcmp(NT[u - 1].oid, NT[i].oid, 20)) NT[u++] = NT[i];
  NTN = u;
  if (!final && NTN <= L_NRUN / 2) return;
  if (NTRUNS >= L_MAXRUNS) die("too many name-hash runs");
  char p[4200]; snprintf(p, sizeof p, "%s/%s%04d", work, NHTAG, NTRUNS++);
  wr_t w; wr_open(&w, p, NULL); wr(&w, NT, NTN * sizeof(nt_t)); wr_close(&w); NTN = 0;
}
static uint8_t *load(int pk, uint64_t off, uint64_t *outn);
static void walk_tree(const char *work, int pk, uint64_t off) {
  uint64_t n; uint8_t *t = load(pk, off, &n);
  if (!t) { N_TREES_BIG++; return; }          /* tree > L_BIG at some chain step: its entries stay unnamed */
  const uint8_t *p = t, *e = t + n;
  while (p < e) {
    const uint8_t *sp = memchr(p, ' ', (size_t)(e - p)); if (!sp) die("tree entry mode");
    const uint8_t *nul = memchr(sp + 1, 0, (size_t)(e - sp - 1)); if (!nul || nul + 21 > e) die("tree entry name");
    int gitlink = sp - p == 6 && !memcmp(p, "160000", 6);   /* submodule commit: not in this repo */
    if (!gitlink) { nt_t *x = &NT[NTN++]; memcpy(x->oid, nul + 1, 20); x->nh = name_hash(sp + 1, (size_t)(nul - sp - 1)); N_ENTS++; if (NTN == L_NRUN) nt_flush(work, 0); }
    p = nul + 21;
  }
  afree(t); N_TREES++;
}
typedef struct { rd_t r; nt_t t; int live; } ntr_t;
static int nt_min(ntr_t *R, int n) { int m = -1; for (int i = 0; i < n; i++) if (R[i].live && (m < 0 || cmpnt(&R[i].t, &R[m].t) < 0)) m = i; return m; }
static int cmpname(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

/* ---- external sort of descriptors: sorted runs of L_CHUNK (3.5 MiB) + k-way merge (linear min scan, runs <= L_MAXRUNS) ---- */
static int cmppo(const void *a, const void *b) {
  const desc_t *x = a, *y = b;
  if (x->pack != y->pack) return x->pack < y->pack ? -1 : 1;
  return x->off < y->off ? -1 : x->off > y->off;
}
static int cmpoi(const void *a, const void *b) {
  const desc_t *x = a, *y = b; int c = memcmp(x->oid, y->oid, 20); if (c) return c;
  return x->pack < y->pack ? -1 : x->pack > y->pack;
}
static void spill_desc(const char *work, const char *tag, int i, desc_t *D, size_t n, int (*cmp)(const void *, const void *)) {
  if (i >= L_MAXRUNS) die("too many descriptor runs");
  qsort(D, n, sizeof(desc_t), cmp);
  char p[4200]; snprintf(p, sizeof p, "%s/%s%04d", work, tag, i);
  wr_t w; wr_open(&w, p, NULL); wr(&w, D, n * sizeof(desc_t)); wr_close(&w);
}
typedef struct { rd_t r; desc_t d; int live; } dr_t;
static void dr_next(dr_t *x) { x->live = rd(&x->r, &x->d, sizeof(desc_t)); }
static dr_t *open_druns(const char *work, const char *tag, int n) {
  dr_t *R = xmalloc(sizeof(dr_t) * (n ? n : 1)); char p[4200];
  for (int i = 0; i < n; i++) { snprintf(p, sizeof p, "%s/%s%04d", work, tag, i); int fd = open(p, O_RDONLY); if (fd < 0) die("open desc run");
    rd_init(&R[i].r, fd, 0, (uint64_t)fsize(fd), IOBUF); dr_next(&R[i]); }
  return R;
}
static int dr_min(dr_t *R, int n, int (*cmp)(const void *, const void *)) {
  int m = -1; for (int i = 0; i < n; i++) if (R[i].live && (m < 0 || cmp(&R[i].d, &R[m].d) < 0)) m = i; return m;
}
static void close_druns(const char *work, const char *tag, dr_t *R, int n) {
  char p[4200];
  for (int i = 0; i < n; i++) { close(R[i].r.fd); afree(R[i].r.buf); snprintf(p, sizeof p, "%s/%s%04d", work, tag, i); unlink(p); }
  afree(R);
}

/* ---------------- reachability GC (plan --gc <refs>) ----------------
   One bit per idx entry (global index = pack base + idx position; for 1M objects 125 KiB). The walk starts at the ref
   tips in <refs> (one 40-hex oid per line; lines starting '#' or '^' and blank lines skipped; zero tips fails closed) and
   marks commit -> tree + parents, tag -> object, tree -> entries (gitlinks skipped). An oid in several packs is marked
   at its lowest pack id, the copy pass 2 keeps. Pass 2 then drops every unmarked object.
   Bounds (fail closed, exit 2): L_GCOIDS objects in the in-memory oid table (20 B each, 20 MiB), L_GCSTACK pending
   commits/trees/tags (4 B each, 4 MiB), commits/trees/tags at most L_BIG (load returns NULL above it), and a reachable
   oid missing from every pack (a corrupt repo or thin pack: pruning against it is unsafe). */
#define L_GCOIDS (1u << 20)
#define L_GCSTACK (1u << 20)
static uint8_t *GCBITS; static uint8_t *GCOID; static uint32_t GCBASE[L_MAXPACKS + 1]; static uint32_t *GCS; static uint32_t GCSN;
static uint64_t GC_REACH, GC_WALKED, GC_REFS;
static int gc_bit(uint32_t g) { return GCBITS[g >> 3] >> (g & 7) & 1; }
static int gc_find(const uint8_t *oid, uint32_t *g) {
  for (int k = 0; k < NP; k++) {
    uint32_t lo = GCBASE[k], hi = GCBASE[k + 1];
    while (lo < hi) { uint32_t m = lo + (hi - lo) / 2; int c = memcmp(GCOID + 20ull * m, oid, 20);
      if (!c) { *g = m; return 1; } if (c < 0) lo = m + 1; else hi = m; }
  }
  return 0;
}
static void gc_hex(const char *h, uint8_t *oid) {
  for (int i = 0; i < 20; i++) { unsigned v; if (sscanf(h + 2 * i, "%2x", &v) != 1) die("gc: bad hex oid"); oid[i] = (uint8_t)v; }
}
static void gc_mark(const uint8_t *oid, int blob) {   /* blob = 1: mark only (never loaded) */
  uint32_t g; char hx[41];
  if (!gc_find(oid, &g)) { hex(oid, hx); fprintf(stderr, "repack64: gc: reachable object %s not in any pack\n", hx); exit(2); }
  if (gc_bit(g)) return;
  GCBITS[g >> 3] |= (uint8_t)(1u << (g & 7)); GC_REACH++;
  if (blob) return;
  if (GCSN >= L_GCSTACK) die("gc: walk stack full (L_GCSTACK)");
  GCS[GCSN++] = g;
}
static void gc_expand(uint32_t g) {
  int pk = 0; while (g >= GCBASE[pk + 1]) pk++;
  uint64_t off = idx_off(&P[pk], g - GCBASE[pk]), root, n; int ty; uint32_t dep;
  resolve_type(pk, off, &ty, &root, &dep);
  if (ty == 3) return;                            /* a ref tip or tag target that is a blob */
  uint8_t *t = load(pk, off, &n); if (!t) die("gc: commit/tree/tag larger than L_BIG");
  const uint8_t *p = t, *e = t + n; uint8_t oid[20]; GC_WALKED++;
  if (ty == 2) {
    while (p < e) {
      const uint8_t *sp = memchr(p, ' ', (size_t)(e - p)); if (!sp) die("gc: tree entry mode");
      const uint8_t *nul = memchr(sp + 1, 0, (size_t)(e - sp - 1)); if (!nul || nul + 21 > e) die("gc: tree entry name");
      size_t ml = (size_t)(sp - p);
      int gitlink = ml == 6 && !memcmp(p, "160000", 6), tree = ml == 5 && !memcmp(p, "40000", 5);
      if (!gitlink) gc_mark(nul + 1, !tree);
      p = nul + 21;
    }
  } else {   /* commit / tag: header lines up to the first blank line */
    while (p < e && *p != '\n') {
      const uint8_t *nl = memchr(p, '\n', (size_t)(e - p)); if (!nl) nl = e;
      size_t l = (size_t)(nl - p);
      if (ty == 1 && l == 45 && !memcmp(p, "tree ", 5)) { gc_hex((const char *)p + 5, oid); gc_mark(oid, 0); }
      else if (ty == 1 && l == 47 && !memcmp(p, "parent ", 7)) { gc_hex((const char *)p + 7, oid); gc_mark(oid, 0); }
      else if (ty == 4 && l == 47 && !memcmp(p, "object ", 7)) { gc_hex((const char *)p + 7, oid); gc_mark(oid, 0); }
      p = nl + 1;
    }
  }
  afree(t);
}
static void gc_walk(const char *refs) {
  double t0 = now(); uint64_t tot = 0;
  for (int k = 0; k < NP; k++) { GCBASE[k] = (uint32_t)tot; tot += P[k].n; if (tot > L_GCOIDS) die("gc: more objects than L_GCOIDS"); }
  GCBASE[NP] = (uint32_t)tot;
  GCBITS = xmalloc(tot / 8 + 1); memset(GCBITS, 0, tot / 8 + 1);
  GCOID = xmalloc(20 * tot + 1); GCS = xmalloc(4ull * L_GCSTACK);
  for (int k = 0; k < NP; k++) xpread(P[k].ifd, GCOID + 20ull * GCBASE[k], 20ull * P[k].n, 8 + 1024);
  FILE *f = fopen(refs, "r"); if (!f) die("gc: open refs"); char line[512]; uint8_t oid[20];
  while (fgets(line, sizeof line, f)) {
    if (line[0] == '#' || line[0] == '^' || line[0] == '\n' || !line[0]) continue;
    if (strspn(line, "0123456789abcdef") < 40) die("gc: refs line is not a 40-hex oid");
    gc_hex(line, oid); gc_mark(oid, 0); GC_REFS++;
    while (GCSN) gc_expand(GCS[--GCSN]);
  }
  fclose(f);
  if (!GC_REFS) die("gc: no ref tips (refusing to prune everything)");
  afree(GCS); afree(GCOID); GCS = NULL; GCOID = NULL;
  fprintf(stderr, "gc: refs=%llu entries=%llu reachable=%llu walked=%llu bitmap_bytes=%llu %.2fs\n", (unsigned long long)GC_REFS,
          (unsigned long long)tot, (unsigned long long)GC_REACH, (unsigned long long)GC_WALKED, (unsigned long long)(tot / 8 + 1), now() - t0);
}

/* Plan modes. FULL: one process does everything. SCAN i/K: pass 1 (headers, type resolution, tree names) for slice i of
   K, then exit; slices are contiguous ranges of the concatenated packs' offsets with about N/K idx entries each (bins of
   T/L_SBINS bytes, so every shard computes the same boundaries and each object is in exactly one slice). Each shard runs
   in its own isolate with its own block cache. MERGE K: pass 2 over the K shards' runs, b*.desc byte-identical to FULL. */
enum { PLAN_FULL, PLAN_SCAN, PLAN_MERGE };
#define L_SBINS 4096
#define L_SHARDS 64
static int list_packs(const char *packdir, char **names) {
  DIR *dd = opendir(packdir); if (!dd) die("opendir packdir");
  int nn = 0; struct dirent *de;
  while ((de = readdir(dd))) { size_t l = strlen(de->d_name);
    if (l > 4 && !strcmp(de->d_name + l - 4, ".idx")) { if (nn >= L_MAXPACKS) die("too many packs"); names[nn] = strdup(de->d_name); names[nn][l-4] = 0; nn++; } }
  closedir(dd);
  qsort(names, nn, sizeof *names, cmpname);
  return nn;
}
static int run_exists(const char *work, const char *tag, int i) {
  char p[4200]; struct stat sb; snprintf(p, sizeof p, "%s/%s%04d", work, tag, i); return stat(p, &sb) == 0;
}
static uint64_t entry_off(int k, uint32_t i, const uint8_t ob[4]) { uint32_t o = be32(ob); return o & 0x80000000u ? idx_off(&P[k], i) : o; }

static void plan(const char *packdir, const char *work, const char *gcrefs, int mode, int shard, int nsh) {
  char path[4200]; double t0 = now();
  char *names[L_MAXPACKS]; int nn = list_packs(packdir, names);
  if (mode != PLAN_SCAN) {   /* packs.txt fixes the pack ids for bucket/assemble; shards list the same sorted names */
    snprintf(path, sizeof path, "%s/packs.txt", work); FILE *lf = fopen(path, "w"); if (!lf) die("packs.txt");
    for (int i = 0; i < nn; i++) fprintf(lf, "%s\n", names[i]);
    fclose(lf);
  }
  uint64_t total_in = 0, nobj = 0, dups = 0, pruned = 0, tcount[8] = {0}, kept = 0;
  char tpo[16] = "po", toi[16] = "oi";
  if (mode == PLAN_SCAN) { snprintf(tpo, sizeof tpo, "s%02d.po", shard); snprintf(toi, sizeof toi, "s%02d.oi", shard); snprintf(NHTAG, sizeof NHTAG, "s%02d.nh", shard); }
  int noi = 0;
  if (mode != PLAN_MERGE) {
    NP = 0; for (int i = 0; i < nn; i++) open_pack(packdir, names[i]);
    if (gcrefs) gc_walk(gcrefs);
    /* slice bounds (SCAN): histogram of entries over L_SBINS equal byte bins of the concatenated packs */
    uint64_t pbase[L_MAXPACKS], T = 0; uint32_t blo = 0, bhi = L_SBINS;
    for (int k = 0; k < NP; k++) { pbase[k] = T; T += P[k].psize; total_in += P[k].n; }
#define SBIN(k, off) ((uint32_t)((pbase[k] + (off)) * L_SBINS / T))
    if (mode == PLAN_SCAN) {
      uint32_t *hist = xmalloc(4 * L_SBINS); memset(hist, 0, 4 * L_SBINS);
      for (int k = 0; k < NP; k++) {
        rd_t rf; rd_init(&rf, P[k].ifd, 8 + 1024 + 24ull * P[k].n, 8 + 1024 + 28ull * P[k].n, 16384); uint8_t ob[4];
        for (uint32_t i = 0; i < P[k].n; i++) { if (!rd(&rf, ob, 4)) die("short idx"); hist[SBIN(k, entry_off(k, i, ob))]++; }
        afree(rf.buf);
      }
      uint64_t cum = 0; blo = bhi = L_SBINS;
      for (uint32_t b = 0; b < L_SBINS; b++) {
        if (blo == L_SBINS && cum * nsh >= (uint64_t)shard * total_in) blo = b;
        if (bhi == L_SBINS && cum * nsh >= (uint64_t)(shard + 1) * total_in) bhi = b;
        cum += hist[b];
      }
      afree(hist);
    }
    /* pass 1a: every idx entry (oid, pack, off), read sequentially per pack, spilled to runs sorted by (pack, off).
       Pass 1b then visits objects in pack-offset order, so the pack is read forward once instead of in random oid order
       (measured 2026-12-03 on neon: 95,653 random 256 KiB block fetches for an 85 MB pack in oid order). */
    desc_t *D = xmalloc(sizeof(desc_t) * L_CHUNK); size_t dn = 0; int npo = 0;
    for (int k = 0; k < NP; k++) {
      rd_t ro, rf; rd_init(&ro, P[k].ifd, 8 + 1024, 8 + 1024 + 20ull * P[k].n, 16384);
      rd_init(&rf, P[k].ifd, 8 + 1024 + 24ull * P[k].n, 8 + 1024 + 28ull * P[k].n, 16384);
      for (uint32_t i = 0; i < P[k].n; i++) {
        desc_t *d = &D[dn]; uint8_t ob[4]; memset(d, 0, sizeof *d);
        if (!rd(&ro, d->oid, 20) || !rd(&rf, ob, 4)) die("short idx");
        d->pack = (uint16_t)k; d->pad = i; d->off = entry_off(k, i, ob);
        if (mode == PLAN_SCAN) { uint32_t b = SBIN(k, d->off); if (b < blo || b >= bhi) continue; }
        dn++; kept++;
        if (dn == L_CHUNK) { spill_desc(work, tpo, npo++, D, dn, cmppo); dn = 0; }
      }
      afree(ro.buf); afree(rf.buf);
    }
#undef SBIN
    if (dn) { spill_desc(work, tpo, npo++, D, dn, cmppo); dn = 0; }
    /* pass 1b: in (pack, off) order: type, size, tree names; spilled again to runs sorted by (oid, pack) */
    NT = xmalloc(sizeof(nt_t) * L_NRUN);
    dr_t *PO = open_druns(work, tpo, npo);
    for (int m; (m = dr_min(PO, npo, cmppo)) >= 0;) {
      desc_t *d = &D[dn++]; *d = PO[m].d; dr_next(&PO[m]);
      hdr_t h; read_hdr(d->pack, d->off, &h); d->kind = (uint8_t)h.type;
      int ty; uint32_t dep;
      resolve_type(d->pack, d->off, &ty, &d->root, &dep); d->type = (uint8_t)ty;
      if (h.type < 5) d->size = h.size;
      else { uint8_t hb[32]; uint64_t want = h.size < 32 ? h.size : 32; inflate_at(d->pack, h.data, hb, want, 1);
             const uint8_t *p = hb, *e = hb + want; delta_hdr(&p, e); d->size = delta_hdr(&p, e); }
      if (d->type == 2 && !getenv("REPACK64_NO_NAMES")) walk_tree(work, d->pack, d->off);
      if (dn == L_CHUNK) { spill_desc(work, toi, noi++, D, dn, cmpoi); dn = 0; }
    }
    close_druns(work, tpo, PO, npo);
    if (dn) { spill_desc(work, toi, noi++, D, dn, cmpoi); dn = 0; }
    afree(D); nt_flush(work, 1); afree(NT);
    if (mode == PLAN_SCAN) {
      printf("scan\t%d\t%d\t%llu\t%u\t%u\n", shard, nsh, (unsigned long long)kept, blo, bhi);
      fprintf(stderr, "plan-scan: shard=%d/%d bins=[%u,%u) entries=%llu of %llu oi_runs=%d nh_runs=%d trees_walked=%llu trees_too_big=%llu entries_named=%llu %.2fs\n",
              shard, nsh, blo, bhi, (unsigned long long)kept, (unsigned long long)total_in, noi, NTRUNS, (unsigned long long)N_TREES,
              (unsigned long long)N_TREES_BIG, (unsigned long long)N_ENTS, now() - t0);
      return;
    }
  }
  double t1 = now();
  /* run names: FULL = oi%04d / nh%04d; MERGE = s<k>.oi%04d / s<k>.nh%04d of every shard (probed with stat) */
  char (*OIN)[24] = xmalloc(24 * L_MAXRUNS), (*NHN)[24] = xmalloc(24 * L_MAXRUNS); int nnh = 0, nois = 0;
  if (mode == PLAN_MERGE) {
    char t[16];
    for (int s = 0; s < nsh; s++) {
      snprintf(t, sizeof t, "s%02d.oi", s); for (int i = 0; run_exists(work, t, i); i++) { if (nois >= L_MAXRUNS) die("too many runs"); snprintf(OIN[nois++], 24, "%s%04d", t, i); }
      snprintf(t, sizeof t, "s%02d.nh", s); for (int i = 0; run_exists(work, t, i); i++) { if (nnh >= L_MAXRUNS) die("too many runs"); snprintf(NHN[nnh++], 24, "%s%04d", t, i); }
    }
    if (!nois) die("plan-merge: no shard runs");
  } else {
    for (int i = 0; i < noi; i++) snprintf(OIN[nois++], 24, "oi%04d", i);
    for (int i = 0; i < NTRUNS; i++) snprintf(NHN[nnh++], 24, "nh%04d", i);
  }
  /* pass 2: merge-join the (oid, pack) runs with the sorted name runs; first (lowest) nh per oid wins */
  ntr_t *NR = xmalloc(sizeof(ntr_t) * (nnh ? nnh : 1));
  for (int i = 0; i < nnh; i++) { snprintf(path, sizeof path, "%s/%s", work, NHN[i]); int fd = open(path, O_RDONLY); if (fd < 0) die("open nh run");
    rd_init(&NR[i].r, fd, 0, (uint64_t)fsize(fd), 8192); NR[i].live = rd(&NR[i].r, &NR[i].t, sizeof(nt_t)); }
  wr_t B[NBUCKET]; uint64_t bcnt[NBUCKET] = {0}, bwt[NBUCKET] = {0}, named = 0;
  for (int b = 0; b < NBUCKET; b++) { snprintf(path, sizeof path, "%s/b%03d.desc", work, b);
    B[b].fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644); if (B[b].fd < 0) die("open desc");
    B[b].buf = NULL; B[b].len = 0; B[b].off = 0; B[b].sha = NULL; }
  /* per-bucket write buffers: 4 KiB each (1 MiB total) */
  uint8_t *bb = xmalloc(NBUCKET * 4096); size_t blen[NBUCKET] = {0};
  dr_t *OI = xmalloc(sizeof(dr_t) * (nois ? nois : 1));
  for (int i = 0; i < nois; i++) { snprintf(path, sizeof path, "%s/%s", work, OIN[i]); int fd = open(path, O_RDONLY); if (fd < 0) die("open desc run");
    rd_init(&OI[i].r, fd, 0, (uint64_t)fsize(fd), IOBUF); dr_next(&OI[i]); }
  desc_t d; uint8_t last[20]; int have_last = 0;
  for (int mi; (mi = dr_min(OI, nois, cmpoi)) >= 0;) {
    d = OI[mi].d; dr_next(&OI[mi]);
    if (have_last && !memcmp(last, d.oid, 20)) { dups++; continue; }   /* same oid in several packs: lowest pack id wins */
    memcpy(last, d.oid, 20); have_last = 1;
    if (GCBITS && !gc_bit(GCBASE[d.pack] + d.pad)) { pruned++; continue; }   /* unreachable from every ref tip */
    tcount[d.type]++; nobj++;
    int got = 0;
    for (int m; (m = nt_min(NR, nnh)) >= 0;) {
      int c = memcmp(NR[m].t.oid, d.oid, 20); if (c > 0) break;
      if (!c && !got) { d.nh = NR[m].t.nh; got = 1; }
      NR[m].live = rd(&NR[m].r, &NR[m].t, sizeof(nt_t)); if (!NR[m].live) close(NR[m].r.fd);
    }
    named += d.nh != 0;
    int b = bucket_of(&d); bcnt[b]++; bwt[b] += weight_of(&d);
    memcpy(bb + b * 4096 + blen[b], &d, sizeof d); blen[b] += sizeof d;
    if (blen[b] + sizeof d > 4096) { if (write(B[b].fd, bb + b * 4096, blen[b]) != (ssize_t)blen[b]) die("write desc"); blen[b] = 0; }
  }
  for (int b = 0; b < NBUCKET; b++) { if (blen[b] && write(B[b].fd, bb + b * 4096, blen[b]) != (ssize_t)blen[b]) die("write desc"); close(B[b].fd); }
  for (int i = 0; i < nois; i++) { close(OI[i].r.fd); afree(OI[i].r.buf); snprintf(path, sizeof path, "%s/%s", work, OIN[i]); unlink(path); }
  for (int i = 0; i < nnh; i++) { if (NR[i].live) close(NR[i].r.fd); afree(NR[i].r.buf); snprintf(path, sizeof path, "%s/%s", work, NHN[i]); unlink(path); }
  afree(OI); afree(NR); afree(bb); afree(OIN); afree(NHN);
  uint64_t bmax = 0; for (int b = 0; b < NBUCKET; b++) if (bcnt[b] > bmax) bmax = bcnt[b];
  for (int b = 0; b < NBUCKET; b++) printf("bw\t%d\t%llu\t%llu\n", b, (unsigned long long)bcnt[b], (unsigned long long)bwt[b]);   /* for the scheduler */
  fprintf(stderr, "plan%s: packs=%d in_entries=%llu unique=%llu dups=%llu pruned=%llu commits=%llu trees=%llu blobs=%llu tags=%llu max_bucket=%llu %.2fs\n",
          mode == PLAN_MERGE ? "-merge" : "", nn, (unsigned long long)total_in, (unsigned long long)nobj, (unsigned long long)dups, (unsigned long long)pruned, (unsigned long long)tcount[1], (unsigned long long)tcount[2],
          (unsigned long long)tcount[3], (unsigned long long)tcount[4], (unsigned long long)bmax, now() - t0);
  fprintf(stderr, "names: trees_walked=%llu trees_too_big=%llu entries=%llu runs=%d oi_runs=%d named=%llu unnamed=%llu join_s=%.2f\n",
          (unsigned long long)N_TREES, (unsigned long long)N_TREES_BIG, (unsigned long long)N_ENTS, nnh, nois,
          (unsigned long long)named, (unsigned long long)(nobj - named), now() - t1);
}

/* ---------------- delta base cache ---------------- */
#define CSLOTS 1024
typedef struct { uint64_t key; uint8_t *buf; uint32_t size; } cslot_t;
static cslot_t CS[CSLOTS]; static uint64_t CBYTES; static uint32_t CHAND;
static cslot_t *cache_get(uint64_t k) { cslot_t *s = &CS[(k * 0x9E3779B97F4A7C15ull) >> 54]; return s->key == k && s->buf ? s : NULL; }
static void cache_drop(cslot_t *s) { if (s->buf) { CBYTES -= s->size; afree(s->buf); s->buf = NULL; s->key = 0; } }
static void cache_put(uint64_t k, const uint8_t *b, uint32_t n) {
  if (n > L_CACHE / 4) return;
  cslot_t *s = &CS[(k * 0x9E3779B97F4A7C15ull) >> 54]; cache_drop(s);
  while (CBYTES + n > L_CACHE) { cache_drop(&CS[CHAND]); CHAND = (CHAND + 1) % CSLOTS; }
  s->buf = xmalloc(n); memcpy(s->buf, b, n); s->size = n; s->key = k; CBYTES += n;
}

/* apply git delta */
static uint8_t *patch(const uint8_t *src, uint64_t sn, const uint8_t *d, uint64_t dn, uint64_t *outn) {
  const uint8_t *p = d, *e = d + dn;
  if (delta_hdr(&p, e) != sn) die("delta src size");
  uint64_t tn = delta_hdr(&p, e); if (tn > L_BIG) return NULL;
  uint8_t *t = xmalloc(tn), *q = t, *qe = t + tn;
  while (p < e) {
    uint8_t c = *p++;
    if (c & 0x80) {
      uint32_t off = 0, sz = 0;
      for (int i = 0; i < 4; i++) if (c & (1 << i)) { if (p >= e) die("delta"); off |= (uint32_t)*p++ << (8 * i); }
      for (int i = 0; i < 3; i++) if (c & (0x10 << i)) { if (p >= e) die("delta"); sz |= (uint32_t)*p++ << (8 * i); }
      if (!sz) sz = 0x10000;
      if ((uint64_t)off + sz > sn || sz > (uint64_t)(qe - q)) die("delta copy out of range");
      memcpy(q, src + off, sz); q += sz;
    } else if (c) { if (c > e - p || c > qe - q) die("delta insert out of range"); memcpy(q, p, c); q += c; p += c; }
    else die("delta op 0");
  }
  if (q != qe) die("delta result size");
  *outn = tn; return t;
}

/* load object content (<= L_BIG at every step); returns NULL if any step exceeds the bound */
static uint8_t *load(int pk, uint64_t off, uint64_t *outn) {
  static uint64_t stk[L_CHAIN + 1]; int ns = 0; hdr_t h; uint8_t *base = NULL; uint64_t bn = 0;
  int cpk[L_CHAIN + 1];
  for (;;) {
    cslot_t *cs = cache_get(K(pk, off));
    if (cs) { base = xmalloc(cs->size); memcpy(base, cs->buf, cs->size); bn = cs->size; break; }
    read_hdr(pk, off, &h);
    if (h.size > L_BIG) return NULL;
    if (h.type < 5) { base = xmalloc(h.size); inflate_at(pk, h.data, base, h.size, 0); bn = h.size; if (ns) cache_put(K(pk, off), base, (uint32_t)bn); break; }
    if (ns >= L_CHAIN) die("chain");
    cpk[ns] = pk; stk[ns++] = off;
    if (h.type == 6) off = h.base_off; else if (!find_oid(h.base_oid, &pk, &off)) die("ref base missing");
  }
  while (ns) {
    ns--; read_hdr(cpk[ns], stk[ns], &h);
    uint8_t *d = xmalloc(h.size); inflate_at(cpk[ns], h.data, d, h.size, 0);
    uint64_t tn; uint8_t *t = patch(base, bn, d, h.size, &tn); afree(d); afree(base);
    if (!t) return NULL;
    base = t; bn = tn;
    if (ns) cache_put(K(cpk[ns], stk[ns]), base, (uint32_t)bn);
  }
  *outn = bn; return base;
}

/* ---------------- delta creation ---------------- */
#define BLK 16
#ifndef L_TRIES
#define L_TRIES 16
#endif
#define RP 0x01000193u
static uint32_t RPOW;   /* RP^(BLK-1) */
typedef struct { int32_t *head, *next; uint32_t mask, nb; } dindex_t;
static uint32_t rhash(const uint8_t *p) { uint32_t h = 0; for (int i = 0; i < BLK; i++) h = h * RP + p[i]; return h; }
static size_t index_bytes(uint64_t n) { uint32_t nb = (uint32_t)(n / BLK), ts = 16; while (ts < nb) ts <<= 1; return (size_t)ts * 4 + (size_t)nb * 4; }
static void index_build(dindex_t *x, const uint8_t *b, uint64_t n) {
  x->nb = (uint32_t)(n / BLK); uint32_t ts = 16; while (ts < x->nb) ts <<= 1; x->mask = ts - 1;
  x->head = xmalloc(ts * 4); x->next = xmalloc((size_t)x->nb * 4 + 4);
  memset(x->head, 0xff, ts * 4);
  for (uint32_t j = 0; j < x->nb; j++) { uint32_t h = rhash(b + (size_t)j * BLK) & x->mask; x->next[j] = x->head[h]; x->head[h] = (int32_t)j; }
}
static void index_free(dindex_t *x) { afree(x->head); afree(x->next); x->head = x->next = NULL; }
typedef struct { uint8_t *p; size_t n, cap; } buf_t;
static int bput(buf_t *o, const void *v, size_t n) { if (o->n + n > o->cap) return 0; memcpy(o->p + o->n, v, n); o->n += n; return 1; }
static int vput(buf_t *o, uint64_t v) { uint8_t b[10]; int i = 0; do { b[i] = v & 127; v >>= 7; if (v) b[i] |= 128; i++; } while (v); return bput(o, b, i); }
static int emit_ins(buf_t *o, const uint8_t *p, size_t n) {
  while (n) { uint8_t c = n > 127 ? 127 : (uint8_t)n; if (!bput(o, &c, 1) || !bput(o, p, c)) return 0; p += c; n -= c; }
  return 1;
}
static int emit_copy(buf_t *o, uint64_t off, uint64_t n) {
  while (n) {
    uint32_t sz = n > 0x10000 ? 0x10000 : (uint32_t)n; uint8_t b[8]; int i = 1; uint8_t c = 0x80;
    for (int k = 0; k < 4; k++) { uint8_t x = (uint8_t)(off >> (8 * k)); if (x) { c |= 1 << k; b[i++] = x; } }
    if (sz != 0x10000) for (int k = 0; k < 3; k++) { uint8_t x = (uint8_t)(sz >> (8 * k)); if (x) { c |= 0x10 << k; b[i++] = x; } }
    b[0] = c; if (!bput(o, b, i)) return 0; off += sz; n -= sz;
  }
  return 1;
}
/* delta of t against base b (indexed by x); returns length or 0 if > o->cap */
static size_t mkdelta(const uint8_t *b, uint64_t bn, const dindex_t *x, const uint8_t *t, uint64_t tn, buf_t *o) {
  o->n = 0;
  if (!vput(o, bn) || !vput(o, tn)) return 0;
  uint64_t i = 0, ins = 0; uint32_t h = 0;
  if (tn >= BLK) h = rhash(t);
  while (i + BLK <= tn) {
    uint64_t bestlen = 0, bestpos = 0; int tries = 0;
    for (int32_t j = x->head[h & x->mask]; j >= 0 && tries < L_TRIES; j = x->next[j], tries++) {
      uint64_t pos = (uint64_t)j * BLK, l = 0;
      while (pos + l < bn && i + l < tn && b[pos + l] == t[i + l]) l++;
      if (l > bestlen) { bestlen = l; bestpos = pos; }
    }
    if (bestlen >= BLK) {
      while (i > ins && bestpos > 0 && b[bestpos - 1] == t[i - 1]) { i--; bestpos--; bestlen++; }
      if (!emit_ins(o, t + ins, i - ins) || !emit_copy(o, bestpos, bestlen)) return 0;
      i += bestlen; ins = i;
      if (i + BLK <= tn) h = rhash(t + i);
    } else {
      if (i + BLK < tn) h = (h - t[i] * RPOW) * RP + t[i + BLK];
      i++;
    }
  }
  if (!emit_ins(o, t + ins, tn - ins)) return 0;
  return o->n;
}

/* ---------------- phase 2: buckets ---------------- */
static z_stream ZD; static uint8_t *ZOUT;
static int LEVEL = 6;
typedef struct { uint8_t oid[20]; uint32_t crc; uint64_t off; uint32_t pad[1]; uint8_t bucket[4]; } ent_t; /* 40 B */
static int enc_hdr(uint8_t *b, int type, uint64_t size) {
  int i = 0; uint8_t c = (uint8_t)(type << 4 | (size & 15)); size >>= 4;
  while (size) { b[i++] = c | 0x80; c = size & 0x7f; size >>= 7; }
  b[i++] = c; return i;
}
static int enc_ofs(uint8_t *b, uint64_t o) {
  uint8_t t[16]; int pos = 15; t[pos] = o & 127;
  while (o >>= 7) t[--pos] = 128 | (--o & 127);
  memcpy(b, t + pos, 16 - pos); return 16 - pos;
}
static uint32_t deflate_out(wr_t *w, const uint8_t *p, uint64_t n, uint32_t crc) {
  if (deflateReset(&ZD) != Z_OK) die("deflateReset");
  ZD.next_in = (uint8_t *)p; ZD.avail_in = (uInt)n;
  for (;;) {
    ZD.next_out = ZOUT; ZD.avail_out = IOBUF;
    int r = deflate(&ZD, Z_FINISH); size_t got = IOBUF - ZD.avail_out;
    crc = crc32(crc, ZOUT, (uInt)got); wr(w, ZOUT, got);
    if (r == Z_STREAM_END) return crc;
    if (r != Z_OK && r != Z_BUF_ERROR) die("deflate");
  }
}
/* stream-copy a source entry's zlib data (validated by inflating into a 64 KiB scratch) */
static uint32_t copy_zlib(wr_t *w, int pk, uint64_t pos, uint64_t size, uint32_t crc) {
  if (inflateReset(&ZI) != Z_OK) die("inflateReset");
  uint64_t got = 0;
  for (;;) {
    size_t n = xpread_some(P[pk].pfd, ZIN, IOBUF, pos); if (!n) die("eof in zlib");
    ZI.next_in = ZIN; ZI.avail_in = (uInt)n; int r = Z_OK;
    while (ZI.avail_in && r != Z_STREAM_END) {
      ZI.next_out = ZOUT; ZI.avail_out = IOBUF; r = inflate(&ZI, Z_NO_FLUSH);
      if (r != Z_OK && r != Z_STREAM_END && r != Z_BUF_ERROR) die("inflate (copy)");
      got += IOBUF - ZI.avail_out;
      if (r == Z_BUF_ERROR && ZI.avail_out) die("inflate stuck");
    }
    size_t used = n - ZI.avail_in; crc = crc32(crc, ZIN, (uInt)used); wr(w, ZIN, used); pos += used;
    if (r == Z_STREAM_END) { if (got != size) die("copy size mismatch"); return crc; }
  }
}
static int cmpdesc(const void *a, const void *b) {
  const desc_t *x = a, *y = b;   /* git: (type, name hash, size desc); unnamed objects by source chain root */
  if (x->nh != y->nh) return x->nh < y->nh ? -1 : 1;
  if (!x->nh && x->root != y->root) return x->root < y->root ? -1 : 1;
  if (x->size != y->size) return x->size > y->size ? -1 : 1;
  return memcmp(x->oid, y->oid, 20);
}
typedef struct { uint8_t *data; uint64_t n, off; dindex_t ix; int type, depth; size_t mem; } win_t;
typedef struct { uint64_t whole, delta, big, bigdelta, fallback, in_bytes, out_bytes; } bstat_t;

static void put_ent(wr_t *ew, const uint8_t *oid, uint32_t crc, uint64_t off) {
  ent_t e; memset(&e, 0, sizeof e); memcpy(e.oid, oid, 20); e.crc = crc; e.off = off; wr(ew, &e, sizeof e);
}
static void raw_entry(wr_t *w, wr_t *ew, const desc_t *d, bstat_t *st) {
  hdr_t h; read_hdr(d->pack, d->off, &h); uint8_t hb[48]; int hl; uint64_t start = w->off; uint32_t crc;
  if (h.type < 5) { hl = enc_hdr(hb, h.type, h.size); st->big++; }
  else {
    uint8_t boid[20];
    if (h.type == 7) memcpy(boid, h.base_oid, 20); else if (!oid_at(d->pack, h.base_off, boid)) die("ofs base oid");
    hl = enc_hdr(hb, 7, h.size); memcpy(hb + hl, boid, 20); hl += 20; st->bigdelta++;
  }
  crc = crc32(0, hb, hl); wr(w, hb, hl);
  crc = copy_zlib(w, d->pack, h.data, h.size, crc);
  put_ent(ew, d->oid, crc, start);
}

/* sub k of nsub (nsub 1 = whole bucket): fine-key range [lo, hi) cut at equal shares of weight_of over the bucket */
static void sub_range(int fd, uint64_t n, desc_t *D, int k, int nsub, uint32_t *lo, uint32_t *hi) {
  *lo = 0; *hi = 1u << FINE_BITS; if (nsub == 1) return;
  uint64_t *H = xmalloc(sizeof(uint64_t) << FINE_BITS), tot = 0; memset(H, 0, sizeof(uint64_t) << FINE_BITS);
  for (uint64_t c0 = 0; c0 < n; c0 += L_CHUNK) {
    uint64_t cn = n - c0 < L_CHUNK ? n - c0 : L_CHUNK; xpread(fd, D, cn * sizeof(desc_t), c0 * sizeof(desc_t));
    for (uint64_t i = 0; i < cn; i++) { uint64_t w = weight_of(&D[i]); H[fine_of(&D[i])] += w; tot += w; }
  }
  /* boundary j = first bin at which the cumulative weight reaches j/nsub of the total (same on every sub) */
  uint64_t cum = 0; uint32_t cut[65]; int j = 1; cut[0] = 0;
  for (uint32_t f = 0; f < (1u << FINE_BITS) && j < nsub; f++) { cum += H[f]; while (j < nsub && cum * nsub >= tot * (uint64_t)j) cut[j++] = f + 1; }
  while (j <= nsub) cut[j++] = 1u << FINE_BITS;
  *lo = cut[k]; *hi = cut[k + 1]; afree(H);
}
static void do_bucket(const char *work, int b, int k, int nsub, bstat_t *st, double *secs) {
  char path[4200], sfx[16]; double t0 = now();
  if (nsub > 1) snprintf(sfx, sizeof sfx, ".k%02dn%02d", k, nsub); else sfx[0] = 0;
  snprintf(path, sizeof path, "%s/b%03d.desc", work, b);
  int fd = open(path, O_RDONLY); if (fd < 0) die("open desc");
  uint64_t n = (uint64_t)fsize(fd) / sizeof(desc_t);
  wr_t w, ew;
  snprintf(path, sizeof path, "%s/b%03d%s.part", work, b, sfx); wr_open(&w, path, NULL);
  snprintf(path, sizeof path, "%s/b%03d%s.ent", work, b, sfx); wr_open(&ew, path, NULL);
  desc_t *D = xmalloc(sizeof(desc_t) * L_CHUNK);
  uint32_t flo, fhi; sub_range(fd, n, D, k, nsub, &flo, &fhi);
  buf_t ob = { xmalloc(L_BIG / 2), 0, L_BIG / 2 };
  buf_t best = { xmalloc(L_BIG / 2), 0, L_BIG / 2 };
  win_t W[L_WINDOW]; int wn = 0; size_t wmem = 0;
  for (uint64_t c0 = 0; c0 < n; c0 += L_CHUNK) {
    uint64_t cn = n - c0 < L_CHUNK ? n - c0 : L_CHUNK;
    xpread(fd, D, cn * sizeof(desc_t), c0 * sizeof(desc_t));
    if (nsub > 1) { uint64_t m = 0; for (uint64_t i = 0; i < cn; i++) { uint32_t f = fine_of(&D[i]); if (f >= flo && f < fhi) D[m++] = D[i]; } cn = m; }
    qsort(D, cn, sizeof(desc_t), cmpdesc);
    for (uint64_t i = 0; i < cn; i++) {
      desc_t *d = &D[i];
      uint8_t *data = NULL; uint64_t dn = 0;
      if (d->size <= L_BIG) data = load(d->pack, d->off, &dn);
      if (!data) { if (d->size <= L_BIG) st->fallback++; raw_entry(&w, &ew, d, st); continue; }
      if (dn != d->size) die("size mismatch");
      st->in_bytes += dn;
      /* try window */
      int bi = -1; size_t blen = 0;
      uint64_t maxd = dn / 2; if (maxd > 20) maxd -= 20;
      for (int k = 0; k < wn; k++) {
        win_t *x = &W[k];
        if (x->type != d->type || x->depth >= L_DEPTH || x->n < BLK || dn < BLK) continue;
        if (x->n > dn * 32 || dn > x->n * 32) continue;
        uint64_t cap = bi >= 0 ? blen - 1 : maxd; if (cap < 8) continue;
        if (!x->ix.head) index_build(&x->ix, x->data, x->n);
        ob.cap = cap;
        size_t l = mkdelta(x->data, x->n, &x->ix, data, dn, &ob);
        if (l) { bi = k; blen = l; buf_t tmp = ob; ob = best; best = tmp; best.cap = L_BIG / 2; ob.cap = L_BIG / 2; }
      }
      uint64_t start = w.off; uint8_t hb[48]; int hl; uint32_t crc; int depth = 0;
      if (bi >= 0) {
        hl = enc_hdr(hb, 6, blen); hl += enc_ofs(hb + hl, start - W[bi].off);
        crc = crc32(0, hb, hl); wr(&w, hb, hl); crc = deflate_out(&w, best.p, blen, crc);
        depth = W[bi].depth + 1; st->delta++;
      } else {
        hl = enc_hdr(hb, d->type, dn); crc = crc32(0, hb, hl); wr(&w, hb, hl); crc = deflate_out(&w, data, dn, crc); st->whole++;
      }
      put_ent(&ew, d->oid, crc, start);
      /* push into window (evict oldest by count / memory) */
      size_t m = dn + index_bytes(dn);   /* budget the index up front */
      while (wn && (wn == L_WINDOW || wmem + m > L_WINMEM)) {
        afree(W[0].data); index_free(&W[0].ix); wmem -= W[0].mem; memmove(W, W + 1, sizeof(win_t) * (wn - 1)); wn--;
      }
      if (m > L_WINMEM) { afree(data); continue; }
      win_t *x = &W[wn++]; x->data = data; x->n = dn; x->off = start; x->type = d->type; x->depth = depth; x->mem = m; x->ix.head = x->ix.next = NULL; wmem += m;
    }
    /* window is kept across chunks; offsets are bucket-local so OFS stays valid */
  }
  while (wn) { wn--; afree(W[wn].data); index_free(&W[wn].ix); }
  st->out_bytes += w.off;
  wr_close(&w); wr_close(&ew); close(fd);
  afree(D); afree(ob.p); afree(best.p);
  *secs = now() - t0;
}

static void buckets(const char *work, int from, int to, int k, int nsub) {
  char path[4200]; snprintf(path, sizeof path, "%s/packs.txt", work);
  char dir[4200]; snprintf(path, sizeof path, "%s/packs.txt", work);
  FILE *f; snprintf(dir, sizeof dir, "%s/packdir.txt", work); f = fopen(dir, "r"); if (!f) die("packdir.txt");
  if (!fgets(dir, sizeof dir, f)) die("packdir"); fclose(f); dir[strcspn(dir, "\n")] = 0;
  open_packs(dir, path);
  if (nsub > 1) snprintf(path, sizeof path, "%s/buckets-%03d.k%02dn%02d.tsv", work, from, k, nsub);
  else snprintf(path, sizeof path, "%s/buckets-%03d.tsv", work, from);
  FILE *tf = fopen(path, "w"); if (!tf) die("buckets.tsv");
  bstat_t tot; memset(&tot, 0, sizeof tot); double t0 = now(), mx = 0; int mxb = -1;
  for (int b = from; b < to; b++) {
    bstat_t st; memset(&st, 0, sizeof st); double s;
    do_bucket(work, b, k, nsub, &st, &s);
    fprintf(tf, "%d\t%.3f\t%llu\t%llu\t%llu\t%llu\t%llu\t%llu\n", b, s, (unsigned long long)st.whole, (unsigned long long)st.delta,
            (unsigned long long)st.big, (unsigned long long)st.bigdelta, (unsigned long long)st.fallback, (unsigned long long)st.out_bytes);
    if (s > mx) { mx = s; mxb = b; }
    tot.whole += st.whole; tot.delta += st.delta; tot.big += st.big; tot.bigdelta += st.bigdelta; tot.fallback += st.fallback;
    tot.in_bytes += st.in_bytes; tot.out_bytes += st.out_bytes;
  }
  fclose(tf);
  fprintf(stderr, "buckets[%d,%d): whole=%llu delta=%llu big_copy=%llu big_delta_copy=%llu fallback_copy=%llu inflated_in=%llu out=%llu max_bucket_s=%.2f (b%d) %.2fs\n",
          from, to, (unsigned long long)tot.whole, (unsigned long long)tot.delta, (unsigned long long)tot.big, (unsigned long long)tot.bigdelta,
          (unsigned long long)tot.fallback, (unsigned long long)tot.in_bytes, (unsigned long long)tot.out_bytes, mx, mxb, now() - t0);
}

/* ---------------- phase 3: assemble ---------------- */
static int cmpent(const void *a, const void *b) { return memcmp(a, b, 20); }
typedef struct { rd_t r; ent_t e; int live; } run_t;
static void assemble(const char *work, const char *outdir) {
  char path[4200]; double t0 = now();
  uint64_t total = 0; static uint64_t ns[L_PARTS]; static char sfx[L_PARTS][12]; static int16_t sb[L_PARTS]; int np = 0;   /* 22 KiB */
  for (int b = 0; b < NBUCKET; b++) {
    snprintf(path, sizeof path, "%s/b%03d.ent", work, b); int fd = open(path, O_RDONLY), nsub = 1;
    for (int t = 2; fd < 0 && t <= 64; t++) { snprintf(path, sizeof path, "%s/b%03d.k00n%02d.ent", work, b, t); fd = open(path, O_RDONLY); if (fd >= 0) nsub = t; }
    if (fd < 0) die("open ent");
    if (np + nsub > L_PARTS) die("too many bucket parts");
    for (int k = 0; k < nsub; k++) {   /* every sub of a split bucket must exist (fail closed) */
      if (nsub > 1) snprintf(sfx[np], 12, ".k%02dn%02d", k, nsub); else sfx[np][0] = 0;
      if (k) { snprintf(path, sizeof path, "%s/b%03d%s.ent", work, b, sfx[np]); fd = open(path, O_RDONLY); if (fd < 0) die("open sub ent"); }
      ns[np] = (uint64_t)fsize(fd) / sizeof(ent_t); total += ns[np]; sb[np++] = b; close(fd);
    }
  }
  if (total >= 0xffffffffull) die("too many objects");
  sha1_t ps; sha1_init(&ps); wr_t w;
  snprintf(path, sizeof path, "%s/tmp.pack", outdir); wr_open(&w, path, &ps);
  uint8_t h[12]; memcpy(h, "PACK", 4); put32(h + 4, 2); put32(h + 8, (uint32_t)total); wr(&w, h, 12);
  ent_t *run = xmalloc(sizeof(ent_t) * L_RUN); size_t rn = 0; int nruns = 0;
  uint32_t fan[256] = {0}; uint8_t *cp = xmalloc(IOBUF * 4);
  for (int q = 0; q < np; q++) {
    uint64_t base = w.off; int b = sb[q];
    snprintf(path, sizeof path, "%s/b%03d%s.part", work, b, sfx[q]); int fd = open(path, O_RDONLY); if (fd < 0) die("open part");
    for (;;) { ssize_t r = read(fd, cp, IOBUF * 4); if (r < 0) die("read part"); if (!r) break; wr(&w, cp, (size_t)r); }
    close(fd);
    snprintf(path, sizeof path, "%s/b%03d%s.ent", work, b, sfx[q]); fd = open(path, O_RDONLY); if (fd < 0) die("open ent");
    rd_t r; rd_init(&r, fd, 0, ns[q] * sizeof(ent_t), IOBUF); ent_t e;
    while (rd(&r, &e, sizeof e)) {
      e.off += base; fan[e.oid[0]]++; run[rn++] = e;
      if (rn == L_RUN) {
        qsort(run, rn, sizeof(ent_t), cmpent);
        if (nruns >= L_MAXRUNS) die("too many runs");
        snprintf(path, sizeof path, "%s/run%04d", work, nruns++); wr_t rw; wr_open(&rw, path, NULL); wr(&rw, run, rn * sizeof(ent_t)); wr_close(&rw); rn = 0;
      }
    }
    afree(r.buf); close(fd);
  }
  if (rn) { qsort(run, rn, sizeof(ent_t), cmpent); snprintf(path, sizeof path, "%s/run%04d", work, nruns++); wr_t rw; wr_open(&rw, path, NULL); wr(&rw, run, rn * sizeof(ent_t)); wr_close(&rw); }
  afree(run); afree(cp);
  wr_flush(&w);
  uint8_t psha[20]; sha1_fin(&ps, psha); w.sha = NULL; wr(&w, psha, 20);
  uint64_t packsize = w.off; wr_close(&w);
  char hx[41]; hex(psha, hx);
  /* idx v2: three section writers + large-offset writer, then hash the file */
  snprintf(path, sizeof path, "%s/tmp.idx", outdir);
  int ifd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644); if (ifd < 0) die("open idx");
  uint8_t hdr[8 + 1024]; memcpy(hdr, "\377tOc", 4); put32(hdr + 4, 2);
  uint32_t cum = 0; for (int i = 0; i < 256; i++) { cum += fan[i]; put32(hdr + 8 + 4 * i, cum); }
  if (pwrite(ifd, hdr, sizeof hdr, 0) != (ssize_t)sizeof hdr) die("pwrite");
  uint64_t so = 1032, sc = so + 20 * total, sf = sc + 4 * total, sl = sf + 4 * total;
  /* sections: oid, crc, off, large -> 4 buffered positional writers */
  struct { uint8_t b[16384]; size_t n; uint64_t at; } *S = xmalloc(4 * sizeof *S);
  uint64_t at[4] = { so, sc, sf, sl }; for (int i = 0; i < 4; i++) { S[i].n = 0; S[i].at = at[i]; }
#define SPUT(i, p, len) do { if (S[i].n + (len) > sizeof S[i].b) { if (pwrite(ifd, S[i].b, S[i].n, (off_t)S[i].at) != (ssize_t)S[i].n) die("pwrite"); S[i].at += S[i].n; S[i].n = 0; } memcpy(S[i].b + S[i].n, p, len); S[i].n += len; } while (0)
  run_t *R = xmalloc(sizeof(run_t) * (nruns ? nruns : 1)); int live = 0;
  for (int i = 0; i < nruns; i++) { snprintf(path, sizeof path, "%s/run%04d", work, i); int fd = open(path, O_RDONLY); if (fd < 0) die("run");
    rd_init(&R[i].r, fd, 0, (uint64_t)fsize(fd), 16384); R[i].live = rd(&R[i].r, &R[i].e, sizeof(ent_t)); live += R[i].live; }
  uint32_t nlarge = 0; uint64_t cnt = 0; uint8_t prev[20]; int hp = 0;
  while (live) {
    int m = -1; for (int i = 0; i < nruns; i++) if (R[i].live && (m < 0 || memcmp(R[i].e.oid, R[m].e.oid, 20) < 0)) m = i;
    ent_t *e = &R[m].e; uint8_t b4[4], b8[8];
    if (hp && !memcmp(prev, e->oid, 20)) die("duplicate oid in output"); memcpy(prev, e->oid, 20); hp = 1;
    SPUT(0, e->oid, 20); put32(b4, e->crc); SPUT(1, b4, 4);
    if (e->off < 0x80000000ull) { put32(b4, (uint32_t)e->off); SPUT(2, b4, 4); }
    else { put32(b4, 0x80000000u | nlarge++); SPUT(2, b4, 4); put32(b8, (uint32_t)(e->off >> 32)); put32(b8 + 4, (uint32_t)e->off); SPUT(3, b8, 8); }
    cnt++;
    R[m].live = rd(&R[m].r, &R[m].e, sizeof(ent_t)); if (!R[m].live) { live--; close(R[m].r.fd); }
  }
  if (cnt != total) die("entry count mismatch");
  for (int i = 0; i < 4; i++) if (S[i].n && pwrite(ifd, S[i].b, S[i].n, (off_t)S[i].at) != (ssize_t)S[i].n) die("pwrite");
  uint64_t end = sl + 8ull * nlarge;
  if (pwrite(ifd, psha, 20, (off_t)end) != 20) die("pwrite");
  sha1_t is; sha1_init(&is); uint8_t *ib = xmalloc(IOBUF); uint64_t p = 0;
  while (p < end + 20) { size_t k = end + 20 - p > IOBUF ? IOBUF : (size_t)(end + 20 - p); xpread(ifd, ib, k, p); sha1_upd(&is, ib, k); p += k; }
  uint8_t isha[20]; sha1_fin(&is, isha);
  if (pwrite(ifd, isha, 20, (off_t)(end + 20)) != 20) die("pwrite");
  close(ifd); afree(ib);
  for (int i = 0; i < nruns; i++) { afree(R[i].r.buf); snprintf(path, sizeof path, "%s/run%04d", work, i); unlink(path); }
  afree(R); afree(S);
  char a[4200], bb[4200];
  snprintf(a, sizeof a, "%s/tmp.pack", outdir); snprintf(bb, sizeof bb, "%s/pack-%s.pack", outdir, hx); if (rename(a, bb)) die("rename pack");
  snprintf(a, sizeof a, "%s/tmp.idx", outdir); snprintf(bb, sizeof bb, "%s/pack-%s.idx", outdir, hx); if (rename(a, bb)) die("rename idx");
  fprintf(stderr, "assemble: objects=%llu pack_bytes=%llu large_offsets=%u runs=%d pack=pack-%s %.2fs\n",
          (unsigned long long)total, (unsigned long long)packsize, nlarge, nruns, hx, now() - t0);
  printf("pack-%s\n", hx);
}

static void zinit(void) {
  memset(&ZI, 0, sizeof ZI); if (inflateInit(&ZI) != Z_OK) die("inflateInit");
  memset(&ZD, 0, sizeof ZD); if (deflateInit(&ZD, LEVEL) != Z_OK) die("deflateInit");
  ZIN = xmalloc(IOBUF); ZOUT = xmalloc(IOBUF);
  MEMOT = calloc(MEMO, sizeof(memo_t)); if (!MEMOT) die("memo");
  RPOW = 1; for (int i = 0; i < BLK - 1; i++) RPOW *= RP;
}
static void save_packdir(const char *work, const char *packdir) {
  char p[4200]; snprintf(p, sizeof p, "%s/packdir.txt", work); FILE *f = fopen(p, "w"); if (!f) die("packdir.txt"); fprintf(f, "%s\n", packdir); fclose(f);
}
int main(int argc, char **argv) {
  if (argc >= 2 && !strcmp(argv[1], "oomtest")) {
    size_t got = 0; for (;;) { volatile char *p = malloc(1 << 20); if (!p) break; p[0] = 1; p[(1 << 20) - 1] = 1; got++; }
    printf("oomtest: malloc(1 MiB) succeeded %zu times, then failed\n", got); return 0;
  }
  SIM = getenv("REPACK64_BLKSIM") != NULL;   /* REPACK64_BLKSIM_N (<= 1024 blocks), REPACK64_BLKSIM_SH (log2 block bytes) */
  if (getenv("REPACK64_BLKSIM_N")) { SIM_N = atoi(getenv("REPACK64_BLKSIM_N")); if (SIM_N < 1 || SIM_N > SIM_MAXN) die("BLKSIM_N"); }
  if (getenv("REPACK64_BLKSIM_SH")) SIM_SH = atoi(getenv("REPACK64_BLKSIM_SH"));
  if (getenv("REPACK64_LEVEL")) LEVEL = atoi(getenv("REPACK64_LEVEL"));
  a_init(); zinit();
  if (argc == 4 && !strcmp(argv[1], "plan")) { save_packdir(argv[3], argv[2]); plan(argv[2], argv[3], NULL, PLAN_FULL, 0, 1); }
  else if (argc == 6 && !strcmp(argv[1], "plan") && !strcmp(argv[4], "--gc")) { save_packdir(argv[3], argv[2]); plan(argv[2], argv[3], argv[5], PLAN_FULL, 0, 1); }
  else if (argc == 6 && !strcmp(argv[1], "plan-scan")) {   /* plan-scan <packdir> <work> <i> <K>: no --gc (the walk needs every pack object) */
    int i = atoi(argv[4]), k = atoi(argv[5]); if (k < 2 || k > L_SHARDS || i < 0 || i >= k) die("plan-scan args");
    plan(argv[2], argv[3], NULL, PLAN_SCAN, i, k); }
  else if (argc == 5 && !strcmp(argv[1], "plan-merge")) {
    int k = atoi(argv[4]); if (k < 2 || k > L_SHARDS) die("plan-merge args");
    save_packdir(argv[3], argv[2]); plan(argv[2], argv[3], NULL, PLAN_MERGE, 0, k); }
  else if (argc == 5 && !strcmp(argv[1], "bucket")) buckets(argv[2], atoi(argv[3]), atoi(argv[4]), 0, 1);
  else if (argc == 7 && !strcmp(argv[1], "bucket")) {   /* bucket <work> <b> <b+1> <k> <nsub>: sub-range k of a split bucket */
    int b = atoi(argv[3]), k = atoi(argv[5]), nsub = atoi(argv[6]);
    if (atoi(argv[4]) != b + 1 || nsub < 2 || nsub > 64 || k < 0 || k >= nsub) die("bucket split args");
    buckets(argv[2], b, b + 1, k, nsub); }
  else if (argc == 4 && !strcmp(argv[1], "assemble")) assemble(argv[2], argv[3]);
  else if (argc == 5 && !strcmp(argv[1], "all")) { save_packdir(argv[3], argv[2]); plan(argv[2], argv[3], NULL, PLAN_FULL, 0, 1); buckets(argv[3], 0, NBUCKET, 0, 1); assemble(argv[3], argv[4]); }
  else { fprintf(stderr, "argc=%d a1=%s ", argc, argc > 1 ? argv[1] : "-"); fprintf(stderr, "usage: repack64 plan|plan-scan|plan-merge|bucket|assemble|all|oomtest ...\n"); return 1; }
  if (SIM) fprintf(stderr, "blksim: src_reads=%llu block_misses=%llu (LRU %d x %d KiB)\n", (unsigned long long)SIM_READS, (unsigned long long)SIM_MISS, SIM_N, 1 << (SIM_SH - 10));
  fprintf(stderr, "arena: peak %.2f MiB of %u MiB\n", A_PEAK / 1048576.0, ARENA_BYTES >> 20);
  return 0;
}
