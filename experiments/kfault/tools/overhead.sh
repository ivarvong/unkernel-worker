#!/bin/bash
# overhead.sh <rounds>: host wall ms (run.ts) of three guest workloads in Node (interpreter, as /run/), alternating:
# the baseline kernel (same tree and kwemu without kfault), the kfault kernel unarmed, the kfault kernel armed with
# one rule that is checked on every syscall and never matches.
K=$S/kfault
cd $K
SYS='dd if=/dev/zero of=/dev/null bs=1 count=300000 2>/dev/null'
CPU='i=0; s=0; while [ $i -lt 60000 ]; do s=$((s+i*i%7)); i=$((i+1)); done; echo $s'
FS='for j in 1 2 3 4; do find /usr /lib /bin -type f 2>/dev/null | xargs cat 2>/dev/null | md5sum; done'
echo '{"rules":[{"name":"never","syscall":"*","comm":"no-such-comm","errno":"EIO"}]}' > runs/never.json
for r in $(seq 1 $1); do
  for v in base unarmed armed; do
    case $v in base) k=runs/unkernel-base.wasm; f=();; unarmed) k=runs/unkernel-kf.wasm; f=();; armed) k=runs/unkernel-kf.wasm; f=(--faults runs/never.json);; esac
    out=$(node --experimental-wasm-jspi tools-kf/run.ts --quiet --kernel $k --distro runs/alpine.erofs --no-net --mem 256 "${f[@]}" -- "$SYS" "$CPU" "$FS" 2>&1 | grep -o '\[exit [0-9]*, [0-9]* insns, [0-9]* ms\]' | sed -E 's/.* ([0-9]+) insns, ([0-9]+) ms.*/\2:\1/' | tr '\n' ' ')
    echo "$r $v $out"
  done
done
