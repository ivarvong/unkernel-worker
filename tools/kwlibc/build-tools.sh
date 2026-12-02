#!/bin/bash
# SPDX-License-Identifier: MIT
# build-tools.sh KWLIBC [OUT]: jq, GNU sed, gawk, bsdtar (libarchive + zlib), GNU make and tcc (aarch64 musl target)
# as Linux programs for wasm64, with the kwcc of ./build.sh (KWLIBC = its OUT). No source is changed for the
# port: configure is told --host=aarch64-linux-musl, which is the truth about the ABI (kwlibc is aarch64's kernel
# ABI), and CC is kwcc. tcc gets the patch every aarch64 musl build of 0.9.27 needs (va_list), nothing for wasm.
#   OUT/bin/{jq,sed,gawk,tar,make,tcc}   OUT/lib/tcc/{libtcc1.a,include/}
# Needs a host gcc (tcc's cross build compiles its own runtime library), curl, make. Downloads the sources.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
K=$(cd "$1" && pwd)/bin
OUT=$(mkdir -p "${2:-out-tools}" && cd "${2:-out-tools}" && pwd)
W=$OUT/work J=${JOBS:-4} H=--host=aarch64-linux-musl
mkdir -p "$W" "$OUT/bin" "$OUT/lib/tcc"
export CC=$K/kwcc AR=$K/kwar RANLIB=$K/kwranlib CFLAGS=-O2 LDFLAGS=-s
get() { # get NAME URL SHA256: download once, check, unpack into $W/NAME
	local f=$W/$1.tar
	[ -f "$f" ] || curl -fsSL --retry 3 -o "$f" "$2"
	echo "$3  $f" | sha256sum -c - >/dev/null
	rm -rf "$W/$1"; mkdir "$W/$1"; tar xf "$f" -C "$W/$1" --strip-components=1
}
get jq https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-1.8.1.tar.gz 2be64e7129cecb11d5906290eba10af694fb9e3e7f9fc208a311dc33ca837eb0
(cd "$W/jq" && ./configure $H --with-oniguruma=builtin --disable-shared --enable-static --disable-docs --disable-maintainer-mode >/dev/null && make -j"$J" >/dev/null 2>&1 && cp jq "$OUT/bin/jq")
get sed https://ftp.gnu.org/gnu/sed/sed-4.9.tar.xz 6e226b732e1cd739464ad6862bd1a1aba42d7982922da7a53519631d24975181
(cd "$W/sed" && ./configure $H --disable-nls --disable-acl --without-selinux >/dev/null && make -j"$J" sed/sed >/dev/null 2>&1 && cp sed/sed "$OUT/bin/sed")
get gawk https://ftp.gnu.org/gnu/gawk/gawk-5.3.2.tar.xz f8c3486509de705192138b00ef2c00bbbdd0e84c30d5c07d23fc73a9dc4cc9cc
(cd "$W/gawk" && ./configure $H --disable-nls --disable-extensions --disable-lint --without-readline --without-mpfr >/dev/null && make -j"$J" >/dev/null 2>&1 && cp gawk "$OUT/bin/gawk")
get zlib https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz 9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
(cd "$W/zlib" && ./configure --static --prefix="$W/sys" >/dev/null && make -j"$J" libz.a >/dev/null 2>&1 && make install >/dev/null 2>&1)
get libarchive https://github.com/libarchive/libarchive/releases/download/v3.8.1/libarchive-3.8.1.tar.xz 19f917d42d530f98815ac824d90c7eaf648e9d9a50e4f309c812457ffa5496b5
(cd "$W/libarchive" && CFLAGS="-O2 -I$W/sys/include" LDFLAGS="-s -L$W/sys/lib" ./configure $H --disable-shared --enable-static --disable-bsdcpio --disable-bsdcat --disable-bsdunzip --disable-acl --disable-xattr --without-xml2 --without-expat --without-openssl --without-lzma --without-bz2lib --without-zstd --without-lz4 --without-libb2 --without-iconv --without-nettle --without-mbedtls --without-cng --without-lzo2 >/dev/null 2>&1 && make -j"$J" bsdtar >/dev/null 2>&1 && cp bsdtar "$OUT/bin/tar")
get make https://ftp.gnu.org/gnu/make/make-4.4.1.tar.gz dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3
(cd "$W/make" && ./configure $H --disable-nls --without-guile --disable-load >/dev/null 2>&1 && make -j"$J" >/dev/null 2>&1 && cp make "$OUT/bin/make")
get tcc https://download-mirror.savannah.gnu.org/releases/tinycc/tcc-0.9.27.tar.bz2 de23af78fca90ce32dff2dd45b3432b2334740bb9bb7b05bf60fdbfc396ceb9c
(cd "$W/tcc" && patch -p1 -s < "$HERE/../wasmexec/tools/tcc-arm64-musl.patch" && cat > kwcfg.h <<'CFG'
#define TCC_TARGET_ARM64 1
#define CONFIG_TCC_MUSL 1
#define CONFIG_TCCDIR "/data/wasm/lib/tcc"
#define TCC_VERSION "0.9.27"
#define CONFIG_TCC_SYSINCLUDEPATHS "/data/wasm/lib/tcc/include:/usr/include"
#define CONFIG_TCC_LIBPATHS "/usr/lib:/lib"
#define CONFIG_TCC_CRTPREFIX "/usr/lib"
#define CONFIG_TCC_ELFINTERP "/lib/ld-musl-aarch64.so.1"
CFG
	: > config.h
	gcc -O2 -w -include kwcfg.h -o tcc-host tcc.c -lm -ldl
	./tcc-host -B. -Iinclude -c lib/lib-arm64.c -o lib-arm64.o && ./tcc-host -ar rcs "$OUT/lib/tcc/libtcc1.a" lib-arm64.o
	"$CC" -O2 -w -include kwcfg.h tcc.c -s -o "$OUT/bin/tcc"
	rm -rf "$OUT/lib/tcc/include" && cp -r include "$OUT/lib/tcc/include")
ls -l "$OUT/bin"
