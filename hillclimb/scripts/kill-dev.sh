#!/bin/bash
# Stop only the hillclimb cf dev on 8792/9240. Never touch 8787/8788/8789/16379/16380.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PIDFILE="$ROOT/hillclimb/logs/cf-dev.pid"
SELF=$$
PARENT=$PPID
kill_tree() {
  local p=$1
  if [ "$p" = "$SELF" ] || [ "$p" = "$PARENT" ]; then return 0; fi
  kill -TERM "$p" 2>/dev/null || true
  for _ in $(seq 1 40); do
    kill -0 "$p" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -KILL "$p" 2>/dev/null || true
}
is_ours() {
  local pid=$1
  [ "$pid" = "$SELF" ] && return 1
  [ "$pid" = "$PARENT" ] && return 1
  local comm cmd cwd
  comm=$(cat /proc/$pid/comm 2>/dev/null || true)
  case "$comm" in
    workerd|cf|node|wrangler|MainThread) ;;
    *) return 1 ;;
  esac
  cmd=$(tr '\0' ' ' < /proc/$pid/cmdline 2>/dev/null || true)
  cwd=$(readlink /proc/$pid/cwd 2>/dev/null || true)
  case "$cmd $cwd" in
    *8787*|*8788*|*8789*|*16379*|*16380*) return 1 ;;
  esac
  # wrangler parent or workerd for this worktree / our ports
  case "$cmd $cwd" in
    *unkernel-hillclimb*cf-wrangler.js*|*unkernel-hillclimb*persist-to*|*socket-addr=entry=127.0.0.1:8792*|*--port\ 8792*|*--inspector-port\ 9240*) return 0 ;;
  esac
  return 1
}
# parents first, then workers
for p in /proc/[0-9]*; do
  pid=${p#/proc/}
  is_ours "$pid" || continue
  comm=$(cat /proc/$pid/comm 2>/dev/null || true)
  case "$comm" in
    node|cf|wrangler|MainThread)
      echo "stopping wrapper pid $pid" >&2
      kill_tree "$pid"
      ;;
  esac
done
for p in /proc/[0-9]*; do
  pid=${p#/proc/}
  is_ours "$pid" || continue
  echo "stopping leftover pid $pid" >&2
  kill_tree "$pid"
done
rm -f "$PIDFILE"
for i in $(seq 1 40); do
  ss -tlnp | rg -q '127.0.0.1:8792\b' || break
  sleep 0.1
done
if ss -tlnp | rg -q '127.0.0.1:8792\b'; then
  echo "8792 still listening after kill" >&2
  ss -tlnp | rg '8792|9240' >&2 || true
  exit 1
fi
ss -tlnp | rg '127.0.0.1:(8787|8788|8789|16379|16380|8792|9240)\b' || true
