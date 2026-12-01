#!/bin/bash
# setup.sh N: dev dirs d1..dN for the memtier tree (own state, own registry, worker unkernel-memtier-local, VM_PREFIX mt).
S=$S
B=$S/memtier-devs
[ -f $B/tok.vars ] || { printf 'VM_TOKEN=%s\nRUN_TOKEN=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > $B/tok.vars; chmod 600 $B/tok.vars; }
for i in $(seq 1 $1); do
  d=$B/d$i; mkdir -p $d
  sed -e "s#chunks-run/cf-worker#memtier-run/cf-worker#" -e "s#name: \"unkernel-chunks-local\"#name: \"unkernel-memtier-local-$i\"#" -e "s#bindings.text(\"chunks-local\")#bindings.text(\"mt\")#" -e "s#?? \"c64\"#?? \"log\"#" $S/chunks-devs/d1/cloudflare.config.ts > $d/cloudflare.config.ts
  cp $S/memtier/cf-worker/dev-local/package.json $d/; ln -sfn ~/code/unkernel-worker/cf-worker/node_modules $d/node_modules
  cp $B/tok.vars $d/.dev.vars; chmod 600 $d/.dev.vars
done
