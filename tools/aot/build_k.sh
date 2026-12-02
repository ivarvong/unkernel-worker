#!/bin/bash
# build_k.sh ELF NAME: translate with model K (in-VM, kwemu regs + TLB) and optimize -> NAME.K.wasm
set -e; cd "$(dirname "$0")"
PYTHONPATH=$HOME/.pi/agent/work/2026-12-02-unkernel-aot/py FMA=${FMA-relaxed} ABI=${ABI-2} NOTRY=${NOTRY-1} python3 aot_k.py "$1" $2.K.wat K
wasm-opt --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --enable-exception-handling --enable-multimemory --enable-simd --enable-relaxed-simd -O3 $2.K.wat -o $2.K.wasm
ls -la $2.K.wasm
