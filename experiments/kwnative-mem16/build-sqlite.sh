#!/bin/bash
# SQLite 3.48.0 CLI (amalgamation sqlite3.c + shell.c) for kwlibc (wasm64). Runs in ukbuild, /w = cs.
set -euo pipefail
cd /w/kw/sqlite/sqlite-amalgamation-3480000; date -u +%T
/w/kw/kwlibc/bin/kwcc -O2 -s -o sqlite3.kwlibc.wasm \
  -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_MATH_FUNCTIONS \
  -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_SECURE_DELETE -DSQLITE_DQS=0 \
  -DHAVE_USLEEP=1 -DHAVE_ISNAN=1 shell.c sqlite3.c -lm 2>&1 | grep -v "^$" | head -40 || true
date -u +%T; ls -l sqlite3.kwlibc.wasm; sha256sum sqlite3.kwlibc.wasm
