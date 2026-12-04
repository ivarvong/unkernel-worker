#!/bin/bash
# ab2.sh VARIANT N: zstd -d to /data per run (R=1 vs R=6) with /data remounted for the request (restored at the end). MEM=48.
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp MEM=48
I="sudo sh /data/wasm/install.sh >/dev/null; echo ok"
case $1 in
nodisc) M='sudo mount -o remount,nodiscard /data && grep " /data " /proc/mounts';;
c30) M='sudo mount -o remount,nodiscard,commit=30 /data && sudo sysctl -q vm.dirty_expire_centisecs=3000 vm.dirty_writeback_centisecs=500 && grep " /data " /proc/mounts';;
base) M='grep " /data " /proc/mounts';;
esac
U='sudo mount -o remount,discard,commit=1 /data; sudo sysctl -q vm.dirty_expire_centisecs=100 vm.dirty_writeback_centisecs=100; grep " /data " /proc/mounts'
PREP='cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar; echo prep'
D='cd /data/b && /data/wasm/lbin/zstd -d -q -f -o o.tar s.zst'; DS='cd /data/b && sha256sum o.tar | cut -c1-16'
for R in 1 6; do args=("$I" "$M" "$PREP"); for i in $(seq $R); do args+=("$D"); done; args+=("$DS" "$U")
  python3 pr.py run kwn64 "m-$1-$2-R$R" "${args[@]}" | head -1 | cut -c1-200; done
