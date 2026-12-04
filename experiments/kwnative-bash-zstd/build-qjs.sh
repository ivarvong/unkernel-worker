#!/bin/bash
# quickjs-ng 0.10.1 qjs CLI for kwlibc (wasm64) ($1=cc, default kwcc; native gcc for the container side). Runs in ukbuild or alpine, /w = cs.
set -euo pipefail
CC=${1:-/w/kw/kwlibc/bin/kwcc}; OUT=${2:-qjs.kwlibc.wasm}
cd /w/kw/w10/quickjs-0.10.1; date -u +%T
$CC -O2 -s -D_GNU_SOURCE -I. -o $OUT gen/repl.c gen/standalone.c qjs.c quickjs-libc.c cutils.c libregexp.c libunicode.c quickjs.c xsum.c -lm 2>&1 | grep -E "error|undefined" | head -40 || true
date -u +%T; ls -l $OUT; sha256sum $OUT
