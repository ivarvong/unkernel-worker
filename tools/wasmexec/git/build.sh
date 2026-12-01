#!/bin/sh
# Build git 2.54.1 for wasm32-wasi (WASI preview1) with zig cc, for kwrun. Downloads the sources; commits no git code.
# Needs zig 0.16 and curl. Output: ./git-2.54.1/git (a .wasm module, ~15.7 MB).
# Stubs (shim/wasi-stubs.c): fork/exec/pipe/dup/dup2/waitpid/kill/sockets fail with ENOSYS; signals, alarm, setitimer and
# flockfile are no-ops; getuid=1000, getpwuid reads $HOME; mkstemp/mkdtemp/getrandom are real. Commands that spawn
# children (repack, gc, fsck's 'refs verify', commit-graph/multi-pack-index verify) fail at that step: run the
# children as separate kwrun commands joined by the guest shell (rev-list | pack-objects, index-pack, refs verify).
set -eu
cd "$(dirname "$0")"; D=$PWD
[ -d zlib-1.3.1 ] || curl -sSL https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz | tar xz
[ -f shim/dlmalloc-2.8.6.c ] || curl -sSfL -o shim/dlmalloc-2.8.6.c https://gee.cs.oswego.edu/pub/misc/malloc.c
[ -d git-2.54.1 ] || curl -sSL https://mirrors.edge.kernel.org/pub/software/scm/git/git-2.54.1.tar.gz | tar xz
mkdir -p zw; for f in adler32 crc32 deflate infback inffast inflate inftrees trees zutil compress uncompr; do zig cc -target wasm32-wasi -O2 -c zlib-1.3.1/$f.c -o zw/$f.o; done
zig ar rcs zw/libz.a zw/*.o; cp zlib-1.3.1/zlib.h zlib-1.3.1/zconf.h zw/
zig cc -target wasm32-wasi -O2 -c shim/wasi-stubs.c -o zw/wasi-stubs.o; zig ar rcs zw/libwasistubs.a zw/wasi-stubs.o
# zig 0.16's wasm32 malloc is a power-of-two size-class allocator that never splits or coalesces (a 1 MiB pack window
# takes a 2 MiB slot, and memory freed in one class is never reused by another), so link dlmalloc as a strong override.
zig cc -target wasm32-wasi -O2 -c shim/wasm-dlmalloc.c -o zw/dlmalloc.o
# index-pack reads its input through a 4 KiB buffer: one guest round trip per 4 KiB. Use 128 KiB.
sed -i.orig 's/^static unsigned char input_buffer\[4096\];/static unsigned char input_buffer[128 * 1024];/' git-2.54.1/builtin/index-pack.c
cat > git-2.54.1/config.mak <<MK
CC = zig cc -target wasm32-wasi
AR = zig ar
CFLAGS = -O2 -I$D/shim -include $D/shim/wasi-shim.h -I$D/zw -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID -Wno-error -Wno-implicit-function-declaration -Wno-int-conversion -Wno-incompatible-pointer-types
LDFLAGS = $D/zw/dlmalloc.o -Wl,-z,stack-size=2097152 -lwasistubs -L$D/zw -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid -lwasi-emulated-mman
NO_MMAP = YesPlease
NO_PTHREADS = YesPlease
NO_CURL = YesPlease
NO_OPENSSL = YesPlease
NO_EXPAT = YesPlease
NO_GETTEXT = YesPlease
NO_PERL = YesPlease
NO_PYTHON = YesPlease
NO_TCLTK = YesPlease
NO_ICONV = YesPlease
NO_UNIX_SOCKETS = YesPlease
NO_IPV6 = YesPlease
NO_RUST = YesPlease
NO_INSTALL_HARDLINKS = YesPlease
NO_NSEC = YesPlease
NO_REGEX = YesPlease
NO_POSIX_GOODIES = UnfortunatelyYes
NO_GECOS_IN_PWENT = YesPlease
NO_SETITIMER = YesPlease
NO_INITGROUPS = YesPlease
HAVE_DEV_TTY =
DC_SHA1 = YesPlease
MK
make -C git-2.54.1 -j8 uname_S=Linux uname_M=wasm32 uname_O=GNU/Linux uname_R=6 uname_P=wasm32 uname_V=1 HAVE_SYNC_FILE_RANGE= HAVE_GETDELIM=YesPlease git
