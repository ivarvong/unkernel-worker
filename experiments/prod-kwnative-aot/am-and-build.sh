#!/bin/bash
set -e; : "${KBUILD:?path to the kernel build checkout}"
git -C $KBUILD/unkernel/vendor/src/linux-wasm-kernel -c user.name=unkernel -c user.email=unkernel@localhost am $KBUILD/unkernel/kernel/patches/linux/wasm-run-wasm-native-processes.patch $KBUILD/unkernel/kernel/patches/linux/wasm-kwnative-a-native-task-whose-user-memory-is-the.patch
git -C $KBUILD/unkernel/vendor/src/linux-wasm-kernel log --oneline -3
cd "$KBUILD/.." && ./dk.sh "KWEMU_JIT=0 KW_SMP=0 /w/kbuild.sh kwnative-jit0 kernel datadisk base"
