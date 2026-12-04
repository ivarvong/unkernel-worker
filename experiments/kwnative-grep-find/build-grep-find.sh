#!/bin/bash
# GNU grep 3.11 + GNU findutils 4.10.0 (find) for kwlibc (wasm64), kwcc -O2 -s, into /w/kw/gnu/out.
# grep without PCRE (--disable-perl-regexp): -E/-F/-G go through gnulib's regex + dfa, pure C.
# kwcc defines no CPU macro; gnulib's sigsegv.c (stack-overflow handler only) gets -D__arm64__ for kwlibc's aarch64
# ucontext layout, as in ../kwnative-py-lzma-diff/build-diff-patch.sh.
# find: kwlibc has no fork, so find-exec-spawn.patch makes -exec/-execdir/-ok start the child with posix_spawnp
# (file actions = what prep_child_for_exec did in the forked child); applied to a copy, s-findutils-4.10.0.
# Sources: grep-3.11.tar.xz sha256 1db2aedd…, findutils-4.10.0.tar.xz sha256 1387e0b6… unpacked in /w/kw/gnu. Runs in ukbuild.
set -euo pipefail
K=/w/kw/kwlibc/bin; G=/w/kw/gnu; O=$G/out; mkdir -p $O; date -u +%T
export CC=$K/kwcc AR=$K/kwar RANLIB=$K/kwranlib CFLAGS=-O2 LDFLAGS=-s; H="--host=aarch64-linux-musl --build=$(uname -m)-linux-gnu"
for p in grep-3.11 findutils-4.10.0; do rm -rf $G/b-$p && mkdir $G/b-$p; done
rm -rf $G/s-findutils-4.10.0 && cp -a $G/findutils-4.10.0 $G/s-findutils-4.10.0 && patch -s -d $G/s-findutils-4.10.0 -p1 < $(dirname $0)/find-exec-spawn.patch
sig() { # $1 = gnulib dir: build its sigsegv object (if any) with -D__arm64__
  local t; t=$(grep -o '[A-Za-z0-9_-]*sigsegv\.o' $1/Makefile | sort -u | tr '\n' ' '); [ -z "$t" ] || make -C $1 $t CFLAGS="-O2 -D__arm64__" >>make.log 2>&1; }
(cd $G/b-grep-3.11 && ../grep-3.11/configure -q $H --disable-nls --disable-perl-regexp --without-libsigsegv >conf.log 2>&1 \
  && { make -C lib -j8 -k >make.log 2>&1 || true; } && sig lib && make -j8 >>make.log 2>&1 || { tail -n 40 conf.log make.log; exit 1; }; cp src/grep $O/grep)
(cd $G/b-findutils-4.10.0 && ../s-findutils-4.10.0/configure -q $H --disable-nls --without-libsigsegv --without-selinux >conf.log 2>&1 \
  && { make -C gl/lib -j8 -k >make.log 2>&1 || true; } && sig gl/lib && make -j8 >>make.log 2>&1 || { tail -n 40 conf.log make.log; exit 1; }; cp find/find $O/find)
date -u +%T; ls -l $O; sha256sum $O/*
