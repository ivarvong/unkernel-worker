#!/bin/bash
# npm run check rc=0 gated deploy of unkernel-aot2 (ivar-individual-account)
W=~/.pi/agent/work/2026-12-04-unkernel-kwnative-bash-zstd; N=$1
cd ~/.pi/agent/worktrees.noindex/unkernel-kwnative-git
. ~/.pi/agent/work/2026-11-30-unkernel-envelope/acct.sh; export TMPDIR=$W/tmp
grep -q 'name: "unkernel-aot2"' cloudflare.config.ts || { echo "wrong worker name"; exit 3; }
/usr/bin/lockf -t 3600 ~/.pi/agent/work/build.lock npm run check > $W/check$N.log 2>&1 && npx cf deploy > $W/deploy$N.log 2>&1; echo "rc=$?"
