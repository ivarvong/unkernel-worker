/* SPDX-License-Identifier: MIT */
/* gen.c: emit a git fast-import stream for a synthetic repo.
 *   gen <binary_bytes> <text_files> <commits> <files_per_commit> <seed>   (GEN_REF=<ref> overrides refs/heads/main)
 * Text: <text_files> JS-like files (~6-12 KB) in 50 dirs; each commit edits <files_per_commit> files (a few lines changed),
 *       so every version deltas against the previous one. Binary: incompressible PRNG blobs, sizes 1-4 MiB (40%),
 *       8-64 MiB (40%), 100-300 MiB (20%), added after the first 20 commits until <binary_bytes> is reached. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
static uint64_t S;
static uint64_t rnd(void) { S ^= S >> 12; S ^= S << 25; S ^= S >> 27; return S * 2685821657736338717ull; }
static const char *W[] = { "const", "let", "return", "function", "await", "async", "if", "else", "for", "while", "request", "response",
  "buffer", "stream", "socket", "header", "body", "client", "pool", "dispatch", "error", "timeout", "retry", "signal", "abort",
  "parse", "chunk", "length", "offset", "value", "result", "options", "callback", "promise", "resolve", "reject", "push", "map" };
#define NW (sizeof W / sizeof *W)
typedef struct { char **lines; int n, cap; } file_t;
static void line(char *b) { int k = 3 + rnd() % 9, o = 0; o += sprintf(b + o, "%*s", (int)(rnd() % 4) * 2, "");
  for (int i = 0; i < k; i++) o += sprintf(b + o, "%s%s", W[rnd() % NW], i + 1 < k ? (rnd() % 3 ? " " : ".") : (rnd() % 2 ? ";" : " {")); }
static void fins(file_t *f, int at) { char b[256]; line(b); if (f->n == f->cap) { f->cap = f->cap * 2 + 64; f->lines = realloc(f->lines, sizeof(char *) * f->cap); }
  memmove(f->lines + at + 1, f->lines + at, sizeof(char *) * (f->n - at)); f->lines[at] = strdup(b); f->n++; }
static void emit_file(int idx, file_t *f) {
  size_t len = 0; for (int i = 0; i < f->n; i++) len += strlen(f->lines[i]) + 1;
  printf("M 100644 inline src/d%02d/f%05d.js\ndata %zu\n", idx % 50, idx, len);
  for (int i = 0; i < f->n; i++) { fputs(f->lines[i], stdout); putchar('\n'); }
  putchar('\n');
}
int main(int argc, char **argv) {
  if (argc != 6) { fprintf(stderr, "usage\n"); return 1; }
  uint64_t binbytes = strtoull(argv[1], 0, 10); int nf = atoi(argv[2]), nc = atoi(argv[3]), per = atoi(argv[4]); S = strtoull(argv[5], 0, 10) | 1;
  file_t *F = calloc(nf, sizeof *F);
  for (int i = 0; i < nf; i++) { int n = 150 + rnd() % 200; for (int j = 0; j < n; j++) fins(&F[i], F[i].n); }
  uint64_t binsofar = 0; int nbin = 0; uint64_t *buf = malloc(64 << 20);
  int bincommits = nc - 20; uint64_t per_bin_commit = bincommits > 0 ? binbytes / bincommits + 1 : 0;
  for (int c = 0; c < nc; c++) {
    printf("commit %s\nmark :%d\ncommitter Gen <gen@example.com> %d +0000\ndata 16\ncommit %08d\n", getenv("GEN_REF") ? getenv("GEN_REF") : "refs/heads/main", c + 1, 1700000000 + c * 600, c);
    if (c) printf("from :%d\n", c);
    if (c == 0) for (int i = 0; i < nf; i++) emit_file(i, &F[i]);
    else for (int k = 0; k < per; k++) {
      int i = rnd() % nf; file_t *f = &F[i]; int edits = 1 + rnd() % 4;
      for (int e = 0; e < edits; e++) { int at = rnd() % f->n; if (rnd() % 2) { free(f->lines[at]); char b[256]; line(b); f->lines[at] = strdup(b); } else fins(f, at); }
      emit_file(i, f);
    }
    uint64_t target = c >= 20 ? per_bin_commit * (c - 19) : 0;
    while (binsofar < target && binsofar < binbytes) {
      uint64_t r = rnd() % 100, sz;
      if (r < 40) sz = (1 << 20) + rnd() % (3 << 20); else if (r < 80) sz = (8ull << 20) + rnd() % (56ull << 20); else sz = (100ull << 20) + rnd() % (200ull << 20);
      if (sz > binbytes - binsofar + (1 << 20)) sz = binbytes - binsofar + (1 << 20);
      printf("M 100644 inline assets/bin%05d.dat\ndata %llu\n", nbin++, (unsigned long long)sz);
      uint64_t left = sz;
      while (left) { uint64_t ch = left > (64 << 20) ? (64 << 20) : left; for (uint64_t j = 0; j < (ch + 7) / 8; j++) buf[j] = rnd(); fwrite(buf, 1, ch, stdout); left -= ch; }
      putchar('\n'); binsofar += sz;
    }
  }
  fprintf(stderr, "gen: commits=%d text_files=%d binaries=%d binary_bytes=%llu\n", nc, nf, nbin, (unsigned long long)binsofar);
  return 0;
}
