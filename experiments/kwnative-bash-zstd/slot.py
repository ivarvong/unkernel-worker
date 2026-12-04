#!/usr/bin/env python3
# slot.py FILE NN: write src/native/slotNN.wasm = FILE + custom section "kwsha" (sha256 of FILE), same bytes as native-bundle.mjs
import sys, hashlib, os
f, nn = sys.argv[1], sys.argv[2]
b = open(f, "rb").read(); sha = hashlib.sha256(b).digest()
body = bytes([5]) + b"kwsha" + sha
dst = os.path.expanduser(f"~/.pi/agent/worktrees.noindex/unkernel-kwnative-git/src/native/slot{nn}.wasm")
open(dst, "wb").write(b + bytes([0, len(body)]) + body)
print(f"slot{nn} {f} {len(b)} B sha256 {sha.hex()}")
