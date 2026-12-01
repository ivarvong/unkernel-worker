#!/bin/bash
# pair.sh <prefix> <rounds> <cmdfile> <A.wasm> <B.wasm>: paired A/B in ONE workerd isolate: A is served as the main kernel,
# B as the alt kernel; each round runs the same commands on VMs kp2-node and kp2-n2 at the same time (one with A, one
# with B; the VMs swap every round). The two kernels share the isolate's thread in 20 ms turns, so a host that changes
# speed slows both alike. Reports per command the B/A ratio of wall time (and insns), per round and the geometric mean.
S=$S
K=$S/kperf R=$S/kperf-run P=$1 N=$2 CF=$3 A=$4 B=$5
cp "$B" $R/cf-worker/.alt.tmp && mv $R/cf-worker/.alt.tmp $R/cf-worker/src/unkernel-alt.wasm
$K/tools-kperf/sync.sh "$A" > /dev/null
for r in $(seq 1 $N); do
  if [ $((r % 2)) = 1 ]; then va=kp2-node vb=kp2-n2; else va=kp2-n2 vb=kp2-node; fi
  $K/tools-kperf/run.sh $va $P-A-$r 112 0 0 $CF > /dev/null &
  pa=$!
  ALT=1 $K/tools-kperf/run.sh $vb $P-B-$r 112 0 0 $CF > /dev/null &
  pb=$!
  wait $pa $pb; echo "round $r done ($va=A $vb=B)"
done
node -e '
const fs=require("fs"); const [P,N]=process.argv.slice(1); const rows={};
for (let r=1;r<=+N;r++) { let a,b; try { a=JSON.parse(fs.readFileSync(`'$K'/runs/${P}-A-${r}.reply.json`)); b=JSON.parse(fs.readFileSync(`'$K'/runs/${P}-B-${r}.reply.json`)); } catch { continue; }
  (a.results||[]).forEach((e,i)=>{ const f=(b.results||[])[i]; if(!f) return; (rows[i] ??= {cmd:e.cmd.replace(/^.*?\( /,"").slice(0,40), q:[], ia:e.insns, ib:f.insns, ms:[]}); rows[i].q.push(f.ms/e.ms); rows[i].ms.push(`${e.ms}/${f.ms}`); }); }
const gm=a=>Math.exp(a.reduce((s,x)=>s+Math.log(x),0)/a.length);
for (const r of Object.values(rows)) console.log(r.cmd.padEnd(42), "B/A", gm(r.q).toFixed(3), "[", r.q.map(x=>x.toFixed(3)).join(" "), "] ms A/B", r.ms.join(" "), "insns", (r.ia/1e6).toFixed(0), (r.ib/1e6).toFixed(0));' $P $N
