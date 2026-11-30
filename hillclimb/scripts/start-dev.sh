#!/bin/bash
# Start an isolated cf dev for hillclimb on 127.0.0.1:8792 (inspector 9240).
# Port 8790 was already bound by sand-host (uid 999) on this box; we do not steal it.
# Does not touch 8787/8788/8789/16379/16380.
set -euo pipefail
export PATH="/home/box/.local/node24/bin:$PATH"
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PORT=8792
IPORT=9240
if [ "${START_FRESH:-0}" != 1 ] && ss -tlnp | rg -q "127.0.0.1:${PORT}\b"; then
  echo "already listening on ${PORT}" >&2
  exit 0
fi
if [ "${START_FRESH:-0}" = 1 ] && ss -tlnp | rg -q "127.0.0.1:${PORT}\b"; then
  echo "START_FRESH=1 but ${PORT} still listening; run kill-dev.sh first" >&2
  exit 1
fi
# Refuse to start if our inspector is taken but the app port is not (partial).
if ss -tlnp | rg -q "127.0.0.1:${IPORT}\b"; then
  echo "inspector ${IPORT} already in use; refusing to start" >&2
  exit 1
fi
mkdir -p "$ROOT/hillclimb/logs" "$ROOT/hillclimb/state" "$ROOT/hillclimb/registry"
cd "$ROOT/dev-local"
export WRANGLER_REGISTRY_PATH="$ROOT/hillclimb/registry"
# persist-to is private to this worktree
LOG="$ROOT/hillclimb/logs/cf-dev.log"
mkdir -p "$ROOT/hillclimb/logs"
# keep old log but watch only the new segment
nohup cf dev -- --ip 127.0.0.1 --port "$PORT" --inspector-port "$IPORT" \
  --persist-to "$ROOT/hillclimb/state" \
  >> "$LOG" 2>&1 &
echo $! > "$ROOT/hillclimb/logs/cf-dev.pid"
# mark current log length so we wait for a NEW Ready on
MARK=$(wc -c < "$LOG" || echo 0)
for i in $(seq 1 120); do
  if tail -c +$((MARK+1)) "$LOG" 2>/dev/null | rg -q "Ready on" && ss -tlnp | rg -q "127.0.0.1:${PORT}\b"; then
    echo "ready on 127.0.0.1:${PORT} after ${i}s (pid $(cat "$ROOT/hillclimb/logs/cf-dev.pid"))" >&2
    exit 0
  fi
  # the wrapper pid must still be alive
  kill -0 "$(cat "$ROOT/hillclimb/logs/cf-dev.pid")" 2>/dev/null || { echo "cf dev exited early"; tail -40 "$LOG"; exit 1; }
  sleep 0.5
done
echo "failed to start; last log:" >&2
tail -50 "$ROOT/hillclimb/logs/cf-dev.log" >&2
exit 1
