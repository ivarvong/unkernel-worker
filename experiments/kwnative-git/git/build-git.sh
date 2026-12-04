#!/bin/bash
# git 2.54.1 for kwlibc (wasm64 Linux ABI). Runs in the ukbuild container, /w = cs.
set -euo pipefail
L=$(ls -d /usr/lib/llvm-2*/bin | tail -1); export PATH=$L:$PATH
cd /w/kw/gitk
Z=/w/kw/kwtools/work/sys
cat > git-2.54.1/config.mak <<MK
CC = /w/kw/kwlibc/bin/kwcc
AR = /w/kw/kwlibc/bin/kwar
RANLIB = /w/kw/kwlibc/bin/kwranlib
CFLAGS = -O2 -DKW_POSIX_SPAWN -I$Z/include -Wno-error
LDFLAGS = -s -L$Z/lib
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
NO_RUST = YesPlease
NO_INSTALL_HARDLINKS = YesPlease
DC_SHA1 = YesPlease
NO_REGEX = NeedsStartEnd
MK
date -u +%T
make -C git-2.54.1 -j8 uname_S=Linux uname_M=aarch64 uname_O=GNU/Linux uname_R=6 uname_P=aarch64 uname_V=1 git 2>&1 | grep -v '^    CC\|^    LINK\|^    AR\|^    GEN' | tail -60
date -u +%T; ls -l git-2.54.1/git; sha256sum git-2.54.1/git
