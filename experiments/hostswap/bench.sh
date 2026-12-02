#!/bin/bash
# bench.sh DELAY_MS: start cf dev (dev-local config) on 8995, run the hog matrix, stop. Hold under lockf.
set -uo pipefail
CF=~/.pi/agent/worktrees.noindex/unkernel-hostpaging
WK=~/.pi/agent/work/2026-12-02-unkernel-hostpaging
export TMPDIR=$WK/tmp
DELAY=${1:-0}; S=$WK/srv-$DELAY; rm -rf "$S"; mkdir -p "$S"
for f in cloudflare.config.ts wrangler.config.ts package.json; do sed "s#\"\.\./#\"$CF/#g" "$CF/dev-local/$f" > "$S/$f"; done
ln -s "$CF/node_modules" "$S/node_modules"
export WRANGLER_REGISTRY_PATH="$S/registry"; mkdir -p "$WRANGLER_REGISTRY_PATH"
TOK=$(openssl rand -hex 24)
( umask 077; printf 'VM_TOKEN=%s\nRUN_TOKEN=%s\nISOLATE_BUDGET_MIB=1024\nE2E_HOOKS=1\n' "$TOK" "$TOK" > "$S/.dev.vars"; [ "$DELAY" != 0 ] && echo "E2E_SAVE_DELAY_MS=$DELAY" >> "$S/.dev.vars" )
set -m
( cd "$S" && exec "$CF/node_modules/.bin/cf" dev --port 8995 --ip 127.0.0.1 --inspector-port 8996 > "$S/dev.log" 2>&1 ) &
DEV=$!; echo $DEV > "$S/dev.pid"
set +m
cleanup() { kill -TERM -- "-$DEV" 2>/dev/null; sleep 2; kill -KILL -- "-$DEV" 2>/dev/null; }
trap cleanup EXIT
for _ in $(seq 1 600); do grep -q "Ready on" "$S/dev.log" 2>/dev/null && break; kill -0 "$DEV" 2>/dev/null || break; sleep 0.2; done
grep -q "Ready on" "$S/dev.log" || { echo "dev did not start"; tail -20 "$S/dev.log"; exit 1; }
echo "dev up"
BASE=http://127.0.0.1:8995 TOK=$TOK OUT=$S node $WK/bench.mjs ${CASES:-}
