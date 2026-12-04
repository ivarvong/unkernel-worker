#!/bin/sh
# SPDX-License-Identifier: MIT
# mk-overlay.sh <overlay dir> <real git> <real exec path> [git-wrap]: a GIT_EXEC_PATH overlay in which `git index-pack`
# (what fetch-pack and clone run) is git.wasm through kwrun; every other command and helper is the real git's.
# Use: GIT_EXEC_PATH=<overlay dir> <real git> clone ...
O=$1 R=$2 X=$3 S=${4:-$(dirname "$0")/git-wrap}; rm -rf "$O"; mkdir -p "$O"
for f in "$X"/*; do ln -s "$f" "$O/$(basename "$f")"; done
rm -f "$O/git"; sed "s#\${KW_REAL_GIT:-/usr/bin/git}#\${KW_REAL_GIT:-$R}#" "$S" > "$O/git"; chmod +x "$O/git"
