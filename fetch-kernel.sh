#!/bin/bash
# SPDX-License-Identifier: MIT
# fetch-kernel.sh [release]: download the kernel bundle to src/unkernel.wasm and check its sha256.
#
# Default: the bundle this Worker is built and tested with, a release asset of the unkernel fork
# (KERNEL_REPO, tag KERNEL_TAG): the fork's `KWEMU_JIT=0 KW_SMP=0 kernel/build.sh kernel` then `datadisk` then `base`
# (one target per invocation; the UP kernel with the fork's patch series, which adds swap and kwtel v2 to upstream's;
# kwemu from the fork's src/ with the JIT compiled out; the base initramfs and data disk template). 10,590,281 bytes.
# `./fetch-kernel.sh release` downloads the stock upstream release kernel instead (no swap, no kwtel).
#
# The fork and its releases are public, so curl downloads anonymously; `gh` is only a fallback.
set -euo pipefail
cd "$(dirname "$0")"
KERNEL_REPO=${KERNEL_REPO:-ivarvong/unkernel}
KERNEL_TAG=${KERNEL_TAG:-worker-kernel-0ae94b94}
# b20ac666: the kwnative kernel (unkernel a82fb08a2 "wasm: kwnative"); not a release asset yet, so a fresh clone copies it in.
KERNEL_SHA=b20ac66639fb4dca6e256b7a844a45180189dfd64e3583cf186c70278c03a74a
RELEASE_SHA=38baa567b6785619df5037fabe0c177223970afb12baf3ad52c74a4f45f21e40
TAG=v0.3.0-261129-61519ce
# src/warm.ts records the kernel's sha in every warm image and refuses an image of another: it must name this pin.
grep -q "KERNEL_SHA = \"$KERNEL_SHA\"" src/warm.ts || { echo "src/warm.ts KERNEL_SHA is not $KERNEL_SHA: update it with the pin" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
out=src/unkernel.wasm tmp=src/unkernel.wasm.part
# src/nativefn.wasm (native functions, tools/nativefn/build.sh) is optional: an empty module (the 8-byte wasm
# header) stands in so the Worker always bundles; src/nativefn.ts then reports the feature unavailable.
[ -f src/nativefn.wasm ] || printf '\0asm\1\0\0\0' > src/nativefn.wasm
# src/native/*.wasm (wasm-native processes, tools/wasmexec/tools/native-bundle.mjs) are optional in the same way.
mkdir -p src/native; for i in 00 01 02 03 04 05 06 07 08 09 10 11 12 13 14 15; do [ -f src/native/slot$i.wasm ] || printf '\0asm\1\0\0\0' > src/native/slot$i.wasm; done
if [ "${1:-}" = release ]; then
	want=$RELEASE_SHA
	curl -fsSL "https://github.com/pithings/unkernel/releases/download/$TAG/unkernel-up.wasm.gz" | gunzip > "$tmp"
else
	want=$KERNEL_SHA
	if [ -f "$out" ] && [ "$(sha256 "$out")" = "$want" ]; then echo "src/unkernel.wasm: ok (already there)"; exit 0; fi
	if ! curl -fsSL -o "$tmp" "https://github.com/$KERNEL_REPO/releases/download/$KERNEL_TAG/unkernel.wasm" 2>/dev/null; then
		command -v gh >/dev/null || { echo "download of $KERNEL_REPO release $KERNEL_TAG failed, and gh is not installed for a retry" >&2; exit 1; }
		gh release download "$KERNEL_TAG" --repo "$KERNEL_REPO" --pattern unkernel.wasm --output "$tmp" --clobber
	fi
fi
got=$(sha256 "$tmp")
if [ "$got" != "$want" ]; then rm -f "$tmp"; echo "src/unkernel.wasm: sha256 $got, expected $want" >&2; exit 1; fi
mv "$tmp" "$out"
echo "src/unkernel.wasm: ok ($want)"
