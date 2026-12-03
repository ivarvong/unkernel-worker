#!/bin/bash
set -euo pipefail
L=$(ls -d /usr/lib/llvm-2*/bin | tail -1); export PATH=$L:/w/unkernel/vendor/toolchain/bin:$PATH
echo "clang: $(command -v clang) $(clang --version|head -1); wasm-ld: $(command -v wasm-ld); llvm-ar: $(command -v llvm-ar)"
export COMPILER_RT_BUILTINS=/w/kw/llvm-project-llvmorg-22.1.8/compiler-rt/lib/builtins JOBS=8
cd /w/kw; date -u +%T; tools/kwlibc/build.sh /w/kw/kwlibc; date -u +%T
mkdir -p /w/kw/kwlibc/work
for t in hello spawn syscost; do /w/kw/kwlibc/bin/kwcc -O2 tools/kwlibc/test/$t.c -o /w/kw/kwlibc/work/$t.wasm; done
tools/kwlibc/build-tools.sh /w/kw/kwlibc /w/kw/kwtools; date -u +%T; ls -l /w/kw/kwtools/bin
