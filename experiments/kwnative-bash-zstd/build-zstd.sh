#!/bin/bash
# zstd 1.5.7 CLI for kwlibc (wasm64), single-threaded (no ZSTD_MULTITHREAD), no asm, no zlib/lzma/lz4. Runs in ukbuild, /w = cs.
set -euo pipefail
cd /w/kw/w10/zstd-1.5.7; date -u +%T
/w/kw/kwlibc/bin/kwcc -O2 -s -o zstd.kwlibc.wasm -DZSTD_DISABLE_ASM -DZSTD_LEGACY_SUPPORT=0 -DBACKTRACE_ENABLE=0 \
  -Ilib -Ilib/common programs/*.c lib/common/*.c lib/compress/*.c lib/decompress/*.c lib/dictBuilder/*.c 2>&1 | grep -E "error|warning: implicit" | head -40 || true
date -u +%T; ls -l zstd.kwlibc.wasm; sha256sum zstd.kwlibc.wasm
