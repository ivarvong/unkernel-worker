#!/bin/bash
# runc.sh <out> [m1 m2 m3]: proof (c) on a freshly wiped kf-blk disk
K=$S/kfault
tok=$(cut -d= -f2 $K/cf-worker/dev-local/.dev.vars); out=$1; shift
node $K/runs/mkc.cjs $(base64 < $K/runs/c-guest.sh | tr -d '\n') $K/runs/c-body-$(basename $out) "$@"
curl -sS --noproxy '*' -m 60 -X POST http://127.0.0.1:8983/disk/kf-blk/wipe -H "authorization: Bearer $tok" >/dev/null
curl -sS --noproxy '*' -m 60 http://127.0.0.1:8983/disk/kf-blk -H "authorization: Bearer $tok" > /dev/null
$K/tools-kf/runone.sh kf-blk - $K/runs/c-body-$(basename $out) $out
grep -q '"failed":"wiped"' $out && $K/tools-kf/runone.sh kf-blk - $K/runs/c-body-$(basename $out) $out
true
