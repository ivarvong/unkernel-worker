#!/bin/bash
# SPDX-License-Identifier: MIT
# Build the native-functions pieces (nothing here is committed; see README.md):
#   src/nativefn.wasm      host module: git v2.54.1 diff-delta.c + sha1dc, zlib 1.3.2 (wasm32, zig)
#   build/nativefn/git     guest git v2.54.1 + git.diff, static aarch64-linux-musl (zig)
#   build/nativefn/check   the host module's C built natively, for check.mjs
# Usage: tools/nativefn/build.sh [host|guest|all]   (default all)
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
B=$ROOT/build/nativefn
ZIG_WANT=0.16.0
GIT_URL=https://www.kernel.org/pub/software/scm/git/git-2.54.1.tar.xz
GIT_SHA=ca988eb9af7d8770339df7cdc38106fec8244664ff886840767cb9be3ef0e16c
ZLIB_URL=https://zlib.net/fossils/zlib-1.3.2.tar.gz
ZLIB_SHA=bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16

have=$(zig version 2>/dev/null || true)
[ "$have" = "$ZIG_WANT" ] || { echo "need zig $ZIG_WANT (have '${have:-none}')" >&2; exit 1; }
mkdir -p "$B"

fetch() { # url sha256 file
	[ -f "$B/$3" ] || { curl -fsSL "$1" -o "$B/$3.part" && mv "$B/$3.part" "$B/$3"; }
	echo "$2  $B/$3" | shasum -a 256 -c - >/dev/null || { echo "sha256 mismatch: $3" >&2; rm -f "$B/$3"; exit 1; }
}
fetch "$GIT_URL" "$GIT_SHA" git-2.54.1.tar.xz
fetch "$ZLIB_URL" "$ZLIB_SHA" zlib-1.3.2.tar.gz
[ -d "$B/zlib-1.3.2" ] || tar -C "$B" -xzf "$B/zlib-1.3.2.tar.gz"
[ -d "$B/git-pristine" ] || { mkdir -p "$B/git-pristine" && tar -C "$B/git-pristine" --strip-components=1 -xJf "$B/git-2.54.1.tar.xz"; }

T=$ROOT/tools/nativefn G=$B/git-pristine Z=$B/zlib-1.3.2 H=$B/host-src
# diff-delta.c and sha1dc/ only, so their quoted #include "git-compat-util.h" finds tools/nativefn's stand-in.
mkdir -p "$H/sha1dc" && cp "$G/diff-delta.c" "$G/delta.h" "$T/git-compat-util.h" "$H/" && cp "$G"/sha1dc/*.[ch] "$H/sha1dc/"
ZSRC="$Z/adler32.c $Z/crc32.c $Z/deflate.c $Z/trees.c $Z/zutil.c $Z/inflate.c $Z/inftrees.c $Z/inffast.c"
HSRC="$T/host.c $H/diff-delta.c $H/sha1dc/sha1.c $H/sha1dc/ubc_check.c $ZSRC"
HDEF="-I$H -I$Z -DSHA1DC_INIT_SAFE_HASH_DEFAULT=0 -w"
EXPORTS=kw_malloc,kw_free,kw_index,kw_index_memsize64,kw_free_index,kw_delta,kw_outsz,kw_deflate,kw_zout,kw_inflate,kw_window,kw_wout,kw_sha1,kw_sha1_init,kw_sha1_final,kw_crc32

host() {
	# 18 MiB initial memory, 256 MiB max; the listener's source cache cap (src/nativefn.ts) bounds growth.
	zig cc -target wasm32-wasi -mexec-model=reactor -O2 -g0 $HDEF $HSRC -o "$ROOT/src/nativefn.wasm" \
		$(printf -- '-Wl,--export=%s ' ${EXPORTS//,/ }) -Wl,--initial-memory=18874368 -Wl,--max-memory=268435456
	zig cc -O2 $HDEF $HSRC "$T/check-native.c" -o "$B/check"
	ls -l "$ROOT/src/nativefn.wasm" "$B/check"
}

guest() {
	local GZ=$B/zlib-a64 S=$B/git-src
	if [ ! -f "$GZ/lib/libz.a" ]; then
		# zlib's configure picks Darwin's libtool on a Mac; build the static library directly.
		rm -rf "$GZ"; mkdir -p "$GZ/lib" "$GZ/include" "$GZ/obj"
		for c in adler32 compress crc32 deflate infback inffast inflate inftrees trees uncompr zutil; do
			zig cc -target aarch64-linux-musl -O2 -c "$Z/$c.c" -o "$GZ/obj/$c.o"
		done
		zig ar rcs "$GZ/lib/libz.a" "$GZ"/obj/*.o
		cp "$Z/zlib.h" "$Z/zconf.h" "$GZ/include/"
	fi
	rm -rf "$S"; cp -R "$G" "$S"
	(cd "$S" && patch -s -p1 < "$T/git.diff")
	cat > "$S/config.mak" <<MAK
CC=zig cc -target aarch64-linux-musl
AR=zig ar
CFLAGS=-O2 -w
LDFLAGS=-static
ZLIB_PATH=$GZ
NO_CURL=1
NO_OPENSSL=1
NO_EXPAT=1
NO_GETTEXT=1
NO_PERL=1
NO_PYTHON=1
NO_TCLTK=1
NO_ICONV=1
NO_REGEX=NeedsStartEnd
# Built-in paths point at Alpine's: templates from /usr/share/git-core; run with GIT_EXEC_PATH set to this git's directory.
prefix=/usr
MAK
	# uname_* on the command line: config.mak.uname reads them before config.mak is included.
	(cd "$S" && make -s -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc)" git \
		uname_S=Linux uname_M=aarch64 uname_O=GNU/Linux uname_R=6.0 uname_P=unknown uname_V=x >/dev/null)
	# Stripped copy for the guest; $S/git keeps symbols (kprof). zig 0.16's objcopy cannot strip ELF.
	local strip; strip=$(command -v llvm-strip || ls /opt/homebrew/opt/llvm*/bin/llvm-strip 2>/dev/null | head -1 || true)
	if [ -n "$strip" ]; then "$strip" -o "$B/git" "$S/git"; else echo "no llvm-strip: unstripped" >&2; cp "$S/git" "$B/git"; fi
	ls -l "$B/git"; shasum -a 256 "$B/git"
}

case "${1:-all}" in
	host) host ;;
	guest) guest ;;
	all) host; guest ;;
	*) echo "usage: $0 [host|guest|all]" >&2; exit 2 ;;
esac
