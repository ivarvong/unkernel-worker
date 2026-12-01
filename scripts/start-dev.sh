#!/bin/bash
# Start (or reuse) local cf dev for the FastAPI + Postgres (and earlier WordPress + kotel) worktree.
# Does not touch ports 8787-8792, 16379, 16380, or any deployed Worker.
set -euo pipefail
# wrangler 4.169 needs Node >= 22.18; the default PATH may have 22.14.
for d in /home/box/.local/node24/bin /workspace/node-v24.22.1-linux-x64/bin; do
  [ -x "$d/node" ] && export PATH="$d:$PATH" && break
done
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEV="$ROOT/dev"
LOG="$DEV/dev.log"
PIDF="$DEV/dev.pid"
PORTF="$DEV/port"
cf="$ROOT/node_modules/.bin/cf"
cd "$DEV"
export WRANGLER_REGISTRY_PATH="$DEV/registry"
mkdir -p "$WRANGLER_REGISTRY_PATH"

forbidden() { case "$1" in 8787|8788|8789|8790|8791|8792|16379|16380) return 0 ;; *) return 1 ;; esac; }
free_port() {
  for _ in $(seq 1 30); do
    p=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
    forbidden "$p" || { echo "$p"; return 0; }
  done
  echo "no free port" >&2; return 1
}

if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null && [ -f "$PORTF" ]; then
  if curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:$(cat "$PORTF")/" || true; then
    # even a 404 means the server is up
    if grep -q "Ready on" "$LOG" 2>/dev/null; then
      echo "already running on 127.0.0.1:$(cat "$PORTF") pid $(cat "$PIDF")"
      exit 0
    fi
  fi
fi

PORT=$(free_port)
IPORT=$(free_port)
echo "$PORT" > "$PORTF"
echo "starting cf dev on 127.0.0.1:$PORT (inspector $IPORT)"
set -m
( exec "$cf" dev --port "$PORT" --ip 127.0.0.1 --inspector-port "$IPORT" > "$LOG" 2>&1 ) &
echo $! > "$PIDF"
set +m
for _ in $(seq 1 600); do
  grep -q "Ready on" "$LOG" 2>/dev/null && break
  kill -0 "$(cat "$PIDF")" 2>/dev/null || break
  perl -e 'select(undef,undef,undef,0.1)'
done
if ! grep -q "Ready on" "$LOG"; then
  echo "FAIL: dev server did not start" >&2
  tail -40 "$LOG" >&2
  exit 1
fi
echo "Ready on 127.0.0.1:$PORT"
