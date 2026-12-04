#!/bin/bash
# libbz2.a (bzip2 1.0.8) + libsqlite3.a (amalgamation 3.48.0) for kwlibc (wasm64) into /w/kw/pydeps. Runs in ukbuild, /w = cs.
set -euo pipefail
K=/w/kw/kwlibc/bin; D=/w/kw/pydeps; rm -rf $D && mkdir -p $D/include $D/lib $D/obj
cd /w/kw/bz2/bzip2-1.0.8; date -u +%T
for f in blocksort huffman crctable randtable compress decompress bzlib; do
  $K/kwcc -O2 -D_FILE_OFFSET_BITS=64 -c $f.c -o $D/obj/bz_$f.o; done
$K/kwar rcs $D/lib/libbz2.a $D/obj/bz_*.o; cp bzlib.h $D/include/
cd /w/kw/sqlite/sqlite-amalgamation-3480000
$K/kwcc -O2 -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION=1 -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_FTS5 \
  -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_DQS=0 -DHAVE_USLEEP=1 -DHAVE_ISNAN=1 -c sqlite3.c -o $D/obj/sqlite3.o
$K/kwar rcs $D/lib/libsqlite3.a $D/obj/sqlite3.o; cp sqlite3.h sqlite3ext.h $D/include/
date -u +%T; ls -l $D/lib; sha256sum $D/lib/*.a
