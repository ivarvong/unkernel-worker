#!/bin/bash
# CPython 3.12.16 for kwlibc (wasm64) with _bz2 + _sqlite3 + _lzma static (libs: ../kwnative-py-bz2-sqlite/build-deps.sh, build-lzma.sh) into /w/kw/py/kw3. Runs in ukbuild, /w = cs.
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
O=$P/kw3; rm -rf $O && mkdir -p $O && cd $O; Y=/w/kw/pydeps
CONFIG_SITE=/w/kw/py/config.site MODULE_BUILDTYPE=static \
CC=/w/kw/kwlibc/bin/kwcc AR=/w/kw/kwlibc/bin/kwar RANLIB=/w/kw/kwlibc/bin/kwranlib \
CFLAGS="-O2" LDFLAGS="-s" ZLIB_CFLAGS="-I$Z/include" ZLIB_LIBS="-L$Z/lib -lz" BZIP2_CFLAGS="-I$Y/include" BZIP2_LIBS="-L$Y/lib -lbz2" LIBSQLITE3_CFLAGS="-I$Y/include" LIBSQLITE3_LIBS="-L$Y/lib -lsqlite3 -lm" LIBLZMA_CFLAGS="-I$Y/include" LIBLZMA_LIBS="-L$Y/lib -llzma" \
$S/configure -q --host=aarch64-unknown-linux-musl --build=$(uname -m)-linux-gnu --with-build-python=$P/native/python \
  --prefix=/data/py --disable-shared --without-ensurepip --disable-test-modules --disable-ipv6 2>&1 | tail -20 || true
grep -E "^(MODULE__BZ2|MODULE__SQLITE3|MODULE__LZMA)_STATE" Makefile || true
grep -E "^(MODULE_BUILDTYPE|DYNLOADFILE|LIBS|MODLIBS)" Makefile || true
make -j8 python > make.log 2>&1; grep -E "error|Error|warning: undefined|undefined symbol" make.log | head -60 || true
date -u +%T; ls -l python; sha256sum python
