#!/bin/bash
# SPDX-License-Identifier: MIT
# build.sh [OUT]: jq, GNU sed, gawk, bsdtar (libarchive + zlib) and tcc (aarch64 musl target) as wasm32-wasip1
# programs for kwrun, plus kwrun itself and tcc's aarch64 runtime library, in OUT (default ./out):
#   OUT/kwrun  OUT/kwrun-proxy  OUT/bin/{jq,sed,gawk,tar,tcc}  OUT/lib/tcc/{libtcc1.a,include/}
# Needs wasi-sdk 29 (WASI_SDK, default /opt/wasi-sdk), zig 0.16 (for kwrun: aarch64-linux-musl), a host gcc
# (tcc's cross build compiles its own runtime library), curl, make. Downloads the sources it builds; commits none.
# Each program links ../libkwcompat (kwcompat.c, kwstat.c): see ../kwcompat.h for what that adds to WASI.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd) WX=$(cd "$(dirname "$0")/.." && pwd)
OUT=$(mkdir -p "${1:-out}" && cd "${1:-out}" && pwd)
SDK=${WASI_SDK:-/opt/wasi-sdk} W=$OUT/work J=${JOBS:-4}
[ -x "$SDK/bin/clang" ] || { echo "wasi-sdk not found at $SDK (set WASI_SDK)" >&2; exit 1; }
mkdir -p "$W" "$OUT/bin" "$OUT/lib/tcc"

# The compiler wrapper: every source sees kwcompat.h, except configure's probes (-E output is parsed; a conftest
# declares the function it looks for with its own prototype).
cat > "$W/wcc" <<SH
#!/bin/sh
inc="-include $WX/kwcompat.h"
for a in "\$@"; do case "\$a" in -E|conftest.c|conftest.cpp) inc="";; esac; done
exec $SDK/bin/clang --target=wasm32-wasip1 -mllvm -wasm-enable-sjlj -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID -isystem $WX/include \$inc "\$@"
SH
chmod +x "$W/wcc"
export CC=$W/wcc AR=$SDK/bin/llvm-ar RANLIB=$SDK/bin/llvm-ranlib CFLAGS=-O2
"$SDK/bin/clang" --target=wasm32-wasip1 -O2 -c "$WX/kwstat.c" -o "$W/kwstat.o"
"$CC" -O2 -c "$WX/kwcompat.c" -o "$W/kwcompat.o"
rm -f "$W/libkwcompat.a"; "$AR" rcs "$W/libkwcompat.a" "$W/kwcompat.o" "$W/kwstat.o"
KWLD="-L$W -Wl,-u,kw_anchor -lkwcompat -Wl,--wrap=stat,--wrap=lstat,--wrap=fstat,--wrap=fstatat,--wrap=chmod,--wrap=fchmod,--wrap=fchmodat,--wrap=statvfs,--wrap=fstatvfs,--wrap=open,--wrap=openat,--wrap=mkdir,--wrap=mkdirat -s -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman -lwasi-emulated-getpid -lsetjmp"

# kwrun twice: under the build-id a Worker with wasm-native processes knows (src/native-wasi.ts KWRUN_BUILD_ID), and
# as kwrun-proxy under another, which that launcher execs for a program the Worker is not bundled with.
zig cc -target aarch64-linux-musl -O2 -static -Wl,--build-id=0x6b7772756e2d6e61746976652d763100 "$WX/kwrun.c" -o "$OUT/kwrun"
zig cc -target aarch64-linux-musl -O2 -static -Wl,--build-id=sha1 "$WX/kwrun.c" -o "$OUT/kwrun-proxy"

get() { # get NAME URL SHA256: download once, check, unpack into $W/NAME
	local f=$W/$1.tar
	[ -f "$f" ] || curl -fsSL --retry 3 -o "$f" "$2"
	echo "$3  $f" | sha256sum -c - >/dev/null
	rm -rf "$W/$1"; mkdir "$W/$1"; tar xf "$f" -C "$W/$1" --strip-components=1
}
get jq https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-1.8.1.tar.gz 2be64e7129cecb11d5906290eba10af694fb9e3e7f9fc208a311dc33ca837eb0
(cd "$W/jq" && LDFLAGS="$KWLD" ./configure --host=wasm32-wasi --with-oniguruma=builtin --disable-shared --enable-static --disable-docs --disable-maintainer-mode >/dev/null && make -j"$J" >/dev/null 2>&1 && cp jq "$OUT/bin/jq")
get sed https://ftp.gnu.org/gnu/sed/sed-4.9.tar.xz 6e226b732e1cd739464ad6862bd1a1aba42d7982922da7a53519631d24975181
(cd "$W/sed" && LDFLAGS="$KWLD" ./configure --host=wasm32-wasi --disable-nls --disable-acl --without-selinux >/dev/null && make -j"$J" sed/sed >/dev/null 2>&1 && cp sed/sed "$OUT/bin/sed")
get gawk https://ftp.gnu.org/gnu/gawk/gawk-5.3.2.tar.xz f8c3486509de705192138b00ef2c00bbbdd0e84c30d5c07d23fc73a9dc4cc9cc
(cd "$W/gawk" && LDFLAGS="$KWLD" ./configure --host=wasm32-wasi --disable-nls --disable-extensions --disable-lint --without-readline --without-mpfr >/dev/null && make -j"$J" gawk >/dev/null 2>&1 || make -j"$J" >/dev/null 2>&1 || true; cp gawk "$OUT/bin/gawk")
get zlib https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz 9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
(cd "$W/zlib" && ./configure --static --prefix="$W/sys" >/dev/null && make -j"$J" libz.a >/dev/null 2>&1 && make install >/dev/null 2>&1)
get libarchive https://github.com/libarchive/libarchive/releases/download/v3.8.1/libarchive-3.8.1.tar.xz 19f917d42d530f98815ac824d90c7eaf648e9d9a50e4f309c812457ffa5496b5
(cd "$W/libarchive" && CFLAGS="-O2 -I$W/sys/include" LDFLAGS="-L$W/sys/lib $KWLD" ./configure --host=wasm32-wasi --disable-shared --enable-static --disable-bsdcpio --disable-bsdcat --disable-bsdunzip --disable-acl --disable-xattr --without-xml2 --without-expat --without-openssl --without-lzma --without-bz2lib --without-zstd --without-lz4 --without-libb2 --without-iconv --without-nettle --without-mbedtls --without-cng --without-lzo2 >/dev/null 2>&1 && make -j"$J" bsdtar >/dev/null 2>&1 && cp bsdtar "$OUT/bin/tar")
# tcc: one process compiles, assembles and links, so it needs no fork. Target aarch64 musl; the patch gives it the
# va_list type musl's headers ask the compiler for. A host build of the same cross compiler makes libtcc1.a.
get tcc https://download-mirror.savannah.gnu.org/releases/tinycc/tcc-0.9.27.tar.bz2 de23af78fca90ce32dff2dd45b3432b2334740bb9bb7b05bf60fdbfc396ceb9c
(cd "$W/tcc" && patch -p1 -s < "$HERE/tcc-arm64-musl.patch" && cat > kwcfg.h <<'H'
#define TCC_TARGET_ARM64 1
#define CONFIG_TCC_MUSL 1
#define CONFIG_TCCDIR "/data/wasm/lib/tcc"
#define TCC_VERSION "0.9.27"
#define CONFIG_TCC_SYSINCLUDEPATHS "/data/wasm/lib/tcc/include:/usr/include"
#define CONFIG_TCC_LIBPATHS "/usr/lib:/lib"
#define CONFIG_TCC_CRTPREFIX "/usr/lib"
#define CONFIG_TCC_ELFINTERP "/lib/ld-musl-aarch64.so.1"
H
	: > config.h
	gcc -O2 -w -include kwcfg.h -o tcc-host tcc.c -lm -ldl
	./tcc-host -B. -Iinclude -c lib/lib-arm64.c -o lib-arm64.o && ./tcc-host -ar rcs "$OUT/lib/tcc/libtcc1.a" lib-arm64.o
	"$CC" -O2 -w -include kwcfg.h tcc.c $KWLD -o "$OUT/bin/tcc"
	rm -rf "$OUT/lib/tcc/include" && cp -r include "$OUT/lib/tcc/include")
cp "$HERE/install.sh" "$OUT/install.sh"
ls -l "$OUT/kwrun" "$OUT/kwrun-proxy" "$OUT/bin" "$OUT/lib/tcc"
