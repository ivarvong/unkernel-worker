#!/bin/bash
# ab.sh: zstd -d per-run cost by target and disk config, n=1 pair (R=1 vs R=6) each. MEM=48. No deploy.
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp MEM=48
I="sudo sh /data/wasm/install.sh >/dev/null; echo ok"
PREP='cd /data/b && /data/wasm/lbin/zstd -3 -q -f -o s.zst src.tar; echo prep'
run() { # tag disk cmd sha
  for R in 1 6; do args=("$I" "$PREP"); for i in $(seq $R); do args+=("$3"); done; args+=("$4")
    DISK="$2" python3 pr.py run kwn64 "$1-R$R" "${args[@]}" | head -1; done; }
D='cd /data/b && /data/wasm/lbin/zstd -d -q -f -o o.tar s.zst'; DS='cd /data/b && sha256sum o.tar | cut -c1-16'
T='cd /data/b && /data/wasm/lbin/zstd -d -q -f -o /tmp/o.tar s.zst'; TS='sha256sum /tmp/o.tar | cut -c1-16'
case "$1" in
base) run base$2 "" "$D" "$DS";;
tmp) run tmp "" "$T" "$TS";;
dirty32) run dirty32 '{"dirtyBytes":33554432}' "$D" "$DS";;
save8) run save8 '{"saveBytes":8388608}' "$D" "$DS";;
nocompact) run nocompact$2 '{"compactMiB":0}' "$D" "$DS";;
esac
