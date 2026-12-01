#!/bin/bash
# ab.sh <prefix> <rounds> <cmdfile> <name=wasm>...: interleaved A/B of kernel bundles on VM kp2-node (round-robin, order rotated
# each round); per-command ms and insns to runs/<prefix>-<name>-<round>.reply.json; summary table at the end. Env SYNC passes on.
S=$S
K=$S/kperf; P=$1 N=$2 CF=$3; shift 3; V=("$@")
for r in $(seq 1 $N); do
  for k in $(seq 0 $((${#V[@]}-1))); do
    i=$(( (k + r) % ${#V[@]} )); name=${V[$i]%%=*}; w=${V[$i]#*=}
    $K/tools-kperf/sync.sh $w > /dev/null
    $K/tools-kperf/run.sh kp2-node $P-$name-$r 112 0 0 $CF > /dev/null
    echo "round $r $name done"
  done
done
node -e '
const fs=require("fs"); const [P,N,...names]=process.argv.slice(1); const rows={};
for (const n of names) for (let r=1;r<=+N;r++) { let j; try { j=JSON.parse(fs.readFileSync(`'$K'/runs/${P}-${n}-${r}.reply.json`)); } catch { continue; }
  (j.results||[]).forEach((e,i)=>{ (rows[i] ??= {cmd:e.cmd.replace(/^.*?\( /,"").slice(0,40)}); (rows[i][n] ??= []).push([e.ms,e.insns,e.code]); }); }
const med=a=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor((s.length-1)/2)]};
for (const r of Object.values(rows)) { const base=names[0]; const b=med(r[base].map(x=>x[0]));
  console.log(r.cmd.padEnd(42), names.map(n=>{ const ms=r[n].map(x=>x[0]); const m=med(ms); return `${n}: ${m}ms [${ms.join(",")}] ${(r[n][0][1]/1e6).toFixed(0)}M rc${r[n].map(x=>x[2]).join("")} ${n===base?"":((100*(m-b)/b).toFixed(1)+"%")}`}).join(" | ")); }' $P $N $(for v in "${V[@]}"; do echo ${v%%=*}; done)
