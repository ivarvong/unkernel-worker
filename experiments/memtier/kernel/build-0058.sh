#!/bin/bash
# Runs inside kwbuild with -v kwb:/w. memtier's own worktree (/w/mt/linux, branch mt-cfg on kw-arm64-user = 0057)
# and build output (/w/mt/kernel-mt, bundle dir /w/mt/base); nothing shared is written.
set -e
K=/w/src/vendor/src/linux-wasm-kernel
[ -d /w/mt/linux ] || git -C $K worktree add -b mt-cfg /w/mt/linux kw-arm64-user
cd /w/mt/linux
C=arch/wasm/configs/kw_defconfig
if ! grep -q '^CONFIG_KSM=y' $C; then
cat >> $C <<'CFG'
# memtier (0058): zstd for zswap/zram, zram writeback, MGLRU (off until enabled at run time), KSM (off until run=1)
CONFIG_CRYPTO_ZSTD=y
CONFIG_ZRAM_BACKEND_ZSTD=y
CONFIG_ZRAM_WRITEBACK=y
CONFIG_LRU_GEN=y
CONFIG_KSM=y
CFG
git -c user.name="Ivar Vong" -c user.email="kernel-wasm@localhost" commit -q -am "wasm: enable zstd, zram writeback, MGLRU and KSM in kw_defconfig" -m "Config only: zstd as a zswap/zram compressor, zram writeback to a backing device, the multi-gen LRU (built, off by default: /sys/kernel/mm/lru_gen/enabled) and KSM (off until /sys/kernel/mm/ksm/run=1)."
fi
git format-patch -1 -o /w/mt/ HEAD
cd /w/src
KSRC=/w/mt/linux KOUT=/w/mt/kernel-mt KW_BASE_OUT=/w/mt/base KWEMU=/w/src/zig-out/lib/libkwemu.a ./kernel/build.sh kernel
grep -E "CONFIG_(CRYPTO_ZSTD|ZRAM_BACKEND_ZSTD|ZRAM_WRITEBACK|LRU_GEN|LRU_GEN_ENABLED|KSM)[= ]" /w/mt/kernel-mt/.config
ls -la /w/mt/kernel-mt/vmlinux32.wasm
