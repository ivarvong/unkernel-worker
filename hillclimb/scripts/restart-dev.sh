#!/bin/bash
# Restart only the hillclimb cf dev, optionally rewriting .dev.vars knobs.
# Usage: restart-dev.sh [KEY=VAL ...]
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
VARS="$ROOT/dev-local/.dev.vars"
# apply KEY=VAL overrides (do not print values that look like tokens)
for kv in "$@"; do
  key=${kv%%=*}; val=${kv#*=}
  case "$key" in
    VM_TOKEN|RUN_TOKEN) echo "refusing to rewrite $key via argv" >&2; exit 2 ;;
  esac
  if grep -q "^${key}=" "$VARS"; then
    tmp=$(mktemp)
    grep -v "^${key}=" "$VARS" > "$tmp"
    printf '%s=%s\n' "$key" "$val" >> "$tmp"
    mv "$tmp" "$VARS"
    chmod 600 "$VARS"
  else
    printf '%s=%s\n' "$key" "$val" >> "$VARS"
    chmod 600 "$VARS"
  fi
  echo "set $key=$val" >&2
done
echo "current knobs:" >&2
grep -E '^(KPROF_|ISOLATE_|DIRTY_|SAVE_CHUNK|COW_|E2E_|SWAP_)' "$VARS" >&2 || true
"$ROOT/hillclimb/scripts/kill-dev.sh"
sleep 0.5
START_FRESH=1 "$ROOT/hillclimb/scripts/start-dev.sh"
