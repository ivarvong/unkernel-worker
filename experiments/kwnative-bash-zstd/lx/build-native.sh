#!/bin/sh
# Native (aarch64 musl, gcc -O2) builds of the same zstd 1.5.7 and quickjs-ng 0.10.1 sources, for the container side.
set -e
sed -i "s/https/http/" /etc/apk/repositories; apk add -q build-base >/dev/null
cd /w/kw/w10/zstd-1.5.7 && gcc -O2 -s -o /o/lx/zstd.native -DZSTD_DISABLE_ASM -DZSTD_LEGACY_SUPPORT=0 -DBACKTRACE_ENABLE=0 -Ilib -Ilib/common programs/*.c lib/common/*.c lib/compress/*.c lib/decompress/*.c lib/dictBuilder/*.c
cd /w/kw/w10/quickjs-0.10.1 && gcc -O2 -s -D_GNU_SOURCE -I. -o /o/lx/qjs.native gen/repl.c gen/standalone.c qjs.c quickjs-libc.c cutils.c libregexp.c libunicode.c quickjs.c xsum.c -lm -lpthread
cd /w/kw/sqlite && tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf /o/lx/src.tar sqlite-amalgamation-3480000 2>/dev/null || tar -cf /o/lx/src.tar sqlite-amalgamation-3480000
ls -l /o/lx; sha256sum /o/lx/*
