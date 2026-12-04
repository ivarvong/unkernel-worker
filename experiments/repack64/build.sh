#!/bin/bash
# SPDX-License-Identifier: MIT
# build.sh: fetch zlib 1.3.1 (sha256-verified), then build into build/:
#   repack64       native (clang)
#   repack64.wasm  wasm32-wasi (zig cc), linear memory imported, declared max 1024 pages = 64 MiB
#   gen            the synthetic-repo generator (mkbig.sh)
# zlib is not vendored here; it is compiled from the upstream release tarball (zlib licence).
set -euo pipefail
E=$(cd "$(dirname "$0")" && pwd); B=$E/build; mkdir -p "$B"
ZV=1.3.1; ZSHA=9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
ZT=$B/zlib-$ZV.tar.gz; Z=$B/zlib-$ZV
if [ ! -f "$Z/zlib.h" ]; then
  [ -f "$ZT" ] || curl -fsSL --max-time 120 -o "$ZT" "https://zlib.net/fossils/zlib-$ZV.tar.gz"
  echo "$ZSHA  $ZT" | shasum -a 256 -c - >/dev/null || { echo "zlib tarball sha256 mismatch" >&2; rm -f "$ZT"; exit 1; }
  tar -xzf "$ZT" -C "$B"
fi
ZS="$Z/adler32.c $Z/crc32.c $Z/deflate.c $Z/inflate.c $Z/inffast.c $Z/inftrees.c $Z/trees.c $Z/zutil.c"
# shellcheck disable=SC2086
clang -O2 -Wall -I"$Z" -o "$B/repack64" "$E/repack64.c" $ZS
# shellcheck disable=SC2086
zig cc -target wasm32-wasi -O2 -I"$Z" -o "$B/repack64.wasm" "$E/repack64.c" $ZS \
  -Wl,--max-memory=67108864 -Wl,-z,stack-size=1048576 -Wl,--import-memory -Wl,--export-memory -Wl,--strip-debug
clang -O2 -Wall -o "$B/gen" "$E/gen.c"
ls -l "$B/repack64" "$B/repack64.wasm" "$B/gen"
# Worker build: drop the zero .bss data (44 MiB arena) so the module is 134 KB; the host gives it a fresh (zeroed) memory.
node "$E/strip-zero.mjs" "$B/repack64.wasm" "$B/repack64.min.wasm" && cp "$B/repack64.min.wasm" "$E/worker/src/repack64.wasm"
