#!/bin/bash
# liblzma.a (xz 5.8.4, single-threaded) for kwlibc (wasm64) into /w/kw/pydeps. Runs in ukbuild, /w = cs.
set -euo pipefail
K=/w/kw/kwlibc/bin; D=/w/kw/pydeps; B=/w/kw/xz/build; rm -rf $B && mkdir -p $B && cd $B; date -u +%T
CC=$K/kwcc AR=$K/kwar RANLIB=$K/kwranlib CFLAGS="-O2" ../xz-5.8.4/configure -q --host=aarch64-unknown-linux-musl \
  --build=$(uname -m)-linux-gnu --disable-threads --disable-shared --enable-static --disable-xz --disable-xzdec \
  --disable-lzmadec --disable-lzmainfo --disable-lzma-links --disable-scripts --disable-doc --disable-nls \
  --disable-sandbox --disable-ifunc --disable-microlzma --disable-lzip-decoder
make -s -C src/liblzma -j8 >make.log 2>&1 || { tail -40 make.log; exit 1; }
cp src/liblzma/.libs/liblzma.a $D/lib/; rm -rf $D/include/lzma $D/include/lzma.h
cp -r ../xz-5.8.4/src/liblzma/api/lzma.h ../xz-5.8.4/src/liblzma/api/lzma $D/include/
date -u +%T; ls -l $D/lib/liblzma.a; sha256sum $D/lib/liblzma.a
