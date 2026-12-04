#!/bin/bash
# benchB.sh: per-run = (wallMs(R=4) - wallMs(R=1)) / 3 (wallMs = the Worker's clock around the Loader RPC), n=3
cd "$(dirname "$0")"
F='local function fib(n) if n<2 then return n end return fib(n-1)+fib(n-2) end'
LF="$F local t=os.clock() local r=fib(32) print(\"luafib32\", r)"
LT='local s=0 local tb={} for i=1,250000 do tb[i]=i*3%1000 end for i=1,#tb do s=s+tb[i] end print("luatab250k", s)'
LS='local parts={} for i=1,100000 do parts[#parts+1]=tostring(i) end local str=table.concat(parts,",") print("luastr100k", #str)'
for n in 1 2 3; do
  for k in fib nbody qsort sha chase; do for R in 1 4; do ./aot.py "B-$k-R$R-$n" bench32 $R $k; done; done
  for k in LF LT LS; do for R in 1 4; do ./aot.py "B-$k-R$R-$n" lua $R -e "${!k}"; done; done
done
./aot.py B-final bench32 1 fib
