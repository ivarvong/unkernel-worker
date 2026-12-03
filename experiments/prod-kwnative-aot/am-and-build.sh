#!/bin/bash
set -e
git -C /Users/ivar/.pi/agent/worktrees.noindex/unkernel-kbuild/cs/unkernel/vendor/src/linux-wasm-kernel -c user.name=unkernel -c user.email=unkernel@localhost am /Users/ivar/.pi/agent/worktrees.noindex/unkernel-kbuild/cs/unkernel/kernel/patches/linux/wasm-run-wasm-native-processes.patch /Users/ivar/.pi/agent/worktrees.noindex/unkernel-kbuild/cs/unkernel/kernel/patches/linux/wasm-kwnative-a-native-task-whose-user-memory-is-the.patch
git -C /Users/ivar/.pi/agent/worktrees.noindex/unkernel-kbuild/cs/unkernel/vendor/src/linux-wasm-kernel log --oneline -3
cd ~/.pi/agent/work/2026-12-02-unkernel-kbuild && ./dk.sh "KWEMU_JIT=0 KW_SMP=0 /w/kbuild.sh kwnative-jit0 kernel datadisk base"
