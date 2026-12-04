#!/bin/bash
# GNU diffutils 3.10 (diff) + GNU patch 2.7.6 for kwlibc (wasm64), kwcc -O2 -s, no source changes, into /w/kw/gnu/out.
# kwcc defines no CPU macro; gnulib's sigsegv.c (stack-overflow handler only) gets -D__arm64__ to pick the aarch64
# ucontext layout kwlibc has; no other file sees it.
# Sources: diffutils-3.10.tar.xz sha256 90e5e93c…, patch-2.7.6.tar.xz sha256 ac610bda… unpacked in /w/kw/gnu. Runs in ukbuild.
set -euo pipefail
K=/w/kw/kwlibc/bin; G=/w/kw/gnu; O=$G/out; mkdir -p $O; date -u +%T
export CC=$K/kwcc AR=$K/kwar RANLIB=$K/kwranlib CFLAGS=-O2 LDFLAGS=-s; H="--host=aarch64-linux-musl --build=$(uname -m)-linux-gnu"
for p in diffutils-3.10 patch-2.7.6; do rm -rf $G/b-$p && mkdir $G/b-$p; done
(cd $G/b-diffutils-3.10 && ../diffutils-3.10/configure -q $H --disable-nls --without-libsigsegv >conf.log 2>&1 \
  && { make -C lib -j8 -k >make.log 2>&1 || true; } && make -C lib libdiffutils_a-sigsegv.o CFLAGS="-O2 -D__arm64__" >>make.log 2>&1 \
  && make -j8 >>make.log 2>&1 || { tail -n 40 conf.log make.log; exit 1; }; cp src/diff $O/diff)
(cd $G/b-patch-2.7.6 && ../patch-2.7.6/configure -q $H --disable-nls --disable-xattr >conf.log 2>&1 \
  && make -j8 >make.log 2>&1 || { tail -n 40 conf.log make.log; exit 1; }; cp src/patch $O/patch)
date -u +%T; ls -l $O; sha256sum $O/*
