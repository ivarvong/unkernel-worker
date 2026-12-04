#!/bin/bash
# CPython 3.12.16 for kwlibc (wasm64, Linux ABI), every stdlib extension static. Runs in the ukbuild container, /w = cs.
# Stage 1: native build python (same version, required for a cross build). Stage 2: cross build with kwcc.
set -euo pipefail
L=$(ls -d /usr/lib/llvm-2*/bin | tail -1); export PATH=$L:$PATH
P=/w/kw/py; S=$P/Python-3.12.16; Z=/w/kw/kwtools/work/sys
date -u +%T
if [ ! -x $P/native/python ]; then
  mkdir -p $P/native && cd $P/native
  $S/configure -q --prefix=/w/kw/py/native/inst --without-ensurepip --disable-test-modules >/dev/null
  make -s -j8 >/dev/null 2>&1; ./python -VV
fi
date -u +%T
rm -rf $P/kw && mkdir -p $P/kw && cd $P/kw
CONFIG_SITE=/w/kw/py/config.site MODULE_BUILDTYPE=static \
CC=/w/kw/kwlibc/bin/kwcc AR=/w/kw/kwlibc/bin/kwar RANLIB=/w/kw/kwlibc/bin/kwranlib \
CFLAGS="-O2" LDFLAGS="-s" ZLIB_CFLAGS="-I$Z/include" ZLIB_LIBS="-L$Z/lib -lz" \
$S/configure -q --host=aarch64-unknown-linux-musl --build=$(uname -m)-linux-gnu --with-build-python=$P/native/python \
  --prefix=/data/py --disable-shared --without-ensurepip --disable-test-modules --disable-ipv6 2>&1 | tail -20 || true
grep -E "^(MODULE_BUILDTYPE|DYNLOADFILE|LIBS|MODLIBS)" Makefile || true
make -j8 python 2>&1 | grep -E "error|Error|warning: undefined|undefined symbol" | head -60 || true
date -u +%T; ls -l python; sha256sum python
