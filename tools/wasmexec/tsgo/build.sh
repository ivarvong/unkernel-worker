#!/bin/bash
# SPDX-License-Identifier: MIT
# tools/wasmexec/tsgo/build.sh [outdir]: build TypeScript 7's compiler (typescript-go, Apache-2.0) as a WASI preview1
# module (tsgo.wasm) for kwrun, plus a native build of the same source as a control. No patch to typescript-go is needed.
#
# Pinned source: npm typescript@7.0.2 (gitHead) = github.com/microsoft/typescript-go tag typescript/v7.0.2, commit below.
# The commit id is the source checksum: the script fails unless the checkout is exactly that commit.
# Same flags as upstream's release build (Herebyfile.mjs getReleaseBuildFlags): CGO_ENABLED=0 -trimpath -ldflags "-s -w
# -X ...core.version=7.0.2". Libs are embedded (no noembed tag), so the module needs no lib.*.d.ts files on disk.
# Go 1.26+ (go.mod). With go1.27.0 darwin/arm64 the output was 47,716,518 B,
# sha256 e2a2427997e82cb828543a1aaa970752dcac935dfd1ed749d46384a449ec51d1 (expect a different hash with another Go).
set -euo pipefail
VERSION=7.0.2
COMMIT=2bd066d87f5bafd315be9f40889d0a60b9e58e0b
OUT=$(cd "${1:-.}" && pwd)
SRC="$OUT/typescript-go"
[ -d "$SRC/.git" ] || git clone --filter=blob:none -q https://github.com/microsoft/typescript-go.git "$SRC"
git -C "$SRC" fetch -q origin "$COMMIT"
git -C "$SRC" -c advice.detachedHead=false checkout -q "$COMMIT"
[ "$(git -C "$SRC" rev-parse HEAD)" = "$COMMIT" ] || { echo "checkout is not $COMMIT" >&2; exit 1; }
FLAGS=(-trimpath "-ldflags=-s -w -X github.com/microsoft/typescript-go/internal/core.version=$VERSION")
cd "$SRC"
CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm go build "${FLAGS[@]}" -o "$OUT/tsgo.wasm" ./cmd/tsgo
CGO_ENABLED=0 go build "${FLAGS[@]}" -o "$OUT/tsgo-native" ./cmd/tsgo
# Optional size pass (binaryen wasm-opt >= 116): 47.7 -> 44.8 MB, identical output on mpl; ~75 s, ~6.6 GB RSS.
# It does not change peak memory (see README); off unless WASM_OPT=1.
if [ "${WASM_OPT:-0}" = 1 ]; then
  wasm-opt -Oz --strip-debug --strip-producers --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int \
    "$OUT/tsgo.wasm" -o "$OUT/tsgo-oz.wasm"
  ls -l "$OUT/tsgo-oz.wasm"; shasum -a 256 "$OUT/tsgo-oz.wasm"
fi
cp LICENSE "$OUT/tsgo.LICENSE"   # Apache-2.0: ship it with the module
ls -l "$OUT/tsgo.wasm" "$OUT/tsgo-native"
shasum -a 256 "$OUT/tsgo.wasm"
