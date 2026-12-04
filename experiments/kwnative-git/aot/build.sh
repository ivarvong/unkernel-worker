#!/bin/bash
# build.sh: bench32 + Lua 5.4.7 aarch64 static ELFs -> AOT wasm (ABI3, arena mask 0x01ffffff, memory 512 512) -> src/aot/*.bin
# Needs zig 0.16, wasm-opt, python3 with capstone (PYTHONPATH=$CAPSTONE_PY), and lua.a64 (zig cc -target aarch64-linux-musl
# -static -O2 -fno-vectorize -DLUA_USE_POSIX, 2026-12-02-unkernel-aot). aot3.py: 2026-12-02-unkernel-aot-native + aot3-mask-mempages.diff.
set -euo pipefail; cd "$(dirname "$0")"; S=../../../src/aot
F="--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --enable-multivalue --enable-simd --enable-relaxed-simd --enable-exception-handling"
zig cc -target aarch64-linux-musl -static -O2 -fno-vectorize -fno-slp-vectorize -o bench32.a64 bench32.c
FMA=relaxed ABI=3 MODEL=M MASK=0x01ffffff MEMPAGES="512 512" PYTHONPATH=$CAPSTONE_PY python3 aot3.py bench32.a64 bench32.M32.wat M > bench32.M32.log
ABI=3 MODEL=M MASK=0x01ffffff MEMPAGES="512 512" PYTHONPATH=$CAPSTONE_PY python3 aot3.py lua.a64 lua.M32.wat M > lua.M32.log
for n in bench32 lua; do wasm-opt $F -O3 $n.M32.wat -o $S/$n.M32.wasm.bin; cp $n.a64 $S/$n.a64.bin; done
shasum -a 256 $S/*.bin
