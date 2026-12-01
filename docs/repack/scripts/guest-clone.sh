#!/bin/sh
# Instrumented clone of cloudflare/workerd for the unkernel guest.
# Emits a PROGRESS_JSON line every ~20s (job tail + /data/repack/progress.jsonl).
# Full clone already ran ~14 min without finishing; this run starts at
# --filter=blob:none (full history, no blobs), then --depth=200 if needed.
set -eu
if command -v sudo >/dev/null 2>&1; then
  sudo install -d -o user -g user /data/repack /data/repack/home
else
  mkdir -p /data/repack /data/repack/home
fi
export HOME=/data/repack/home
export GIT_TERMINAL_PROMPT=0
LOG=/data/repack/guest.log
touch "$LOG" /data/repack/progress.jsonl
# stdout goes to the job out file (tail is what the host polls).
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }

echo "filter=blob:none" > /data/repack/clone.mode
echo "init" > /data/repack/phase
: > /data/repack/clone.out

# Strip characters that would break a one-line JSON string.
json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' ' ' | cut -c1-400; }

sample() {
  ts=$(now)
  mode=$(cat /data/repack/clone.mode 2>/dev/null || echo unknown)
  phase=$(cat /data/repack/phase 2>/dev/null || echo unknown)
  repo=/data/repack/workerd
  du_repo=0 du_git=0 du_pack=0
  [ -e "$repo" ] && du_repo=$(du -sb "$repo" 2>/dev/null | awk '{print $1}')
  [ -e "$repo/.git" ] && du_git=$(du -sb "$repo/.git" 2>/dev/null | awk '{print $1}')
  [ -e "$repo/.git/objects/pack" ] && du_pack=$(du -sb "$repo/.git/objects/pack" 2>/dev/null | awk '{print $1}')
  objects=$(git -C "$repo" count-objects -v 2>/dev/null | tr '\n' ';' || true)
  mem_total=$(awk '/MemTotal:/{print $2}' /proc/meminfo)
  mem_free=$(awk '/MemFree:/{print $2}' /proc/meminfo)
  mem_avail=$(awk '/MemAvailable:/{print $2}' /proc/meminfo)
  swap_total=$(awk '/SwapTotal:/{print $2}' /proc/meminfo)
  swap_free=$(awk '/SwapFree:/{print $2}' /proc/meminfo)
  swap_used=$(( ${swap_total:-0} - ${swap_free:-0} ))
  loadavg=$(cat /proc/loadavg 2>/dev/null || true)
  df=$(df -P /data 2>/dev/null | tail -n 1 || true)
  gitps=$(ps -o pid,rss,args 2>/dev/null | grep -F '[g]it' || ps 2>/dev/null | grep ' git' | grep -v grep || true)
  gitprog=$(tr '\r' '\n' < /data/repack/clone.out 2>/dev/null | grep -E 'Receiving|Resolving|Counting|Compressing|Updating|Checking|Filtering|done' | tail -n 1 || true)
  # JSONL line (no jq in the alpine base).
  line=$(printf '{"ts":%s,"clone_mode":"%s","phase":"%s","du_repo":%s,"du_git":%s,"du_pack":%s,"mem_total_kb":%s,"mem_free_kb":%s,"mem_avail_kb":%s,"swap_total_kb":%s,"swap_free_kb":%s,"swap_used_kb":%s,"loadavg":"%s","df":"%s","objects":"%s","git_progress":"%s","gitps":"%s"}' \
    "$ts" "$(json_str "$mode")" "$(json_str "$phase")" \
    "${du_repo:-0}" "${du_git:-0}" "${du_pack:-0}" \
    "${mem_total:-0}" "${mem_free:-0}" "${mem_avail:-0}" \
    "${swap_total:-0}" "${swap_free:-0}" "${swap_used:-0}" \
    "$(json_str "$loadavg")" "$(json_str "$df")" "$(json_str "$objects")" \
    "$(json_str "$gitprog")" "$(json_str "$gitps")")
  printf 'PROGRESS_JSON %s\n' "$line" | tee -a /data/repack/progress.jsonl "$LOG" >&3
}

# Sampler first, so the tail has a sample even before git starts.
sample
(
  while sleep 20; do
    sample
  done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT INT TERM

log "GUEST_CLONE_START t=$(now) host=$(hostname 2>/dev/null || true) uname=$(uname -a)"
free -m | tee /data/repack/free-start.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-start.txt || true
df -h /data | tee /data/repack/df-start.txt | tee -a "$LOG" >&3 || true

if ! command -v git >/dev/null 2>&1; then
  echo "apk" > /data/repack/phase
  log "APK_GIT_START t=$(now)"
  t0=$(now)
  if ! sudo apk add --no-cache git ca-certificates; then
    log "APK_GIT_FAIL sec=$(($(now)-t0))"
    echo "apk-failed" > /data/repack/phase
    sample
    exit 2
  fi
  log "APK_GIT_OK sec=$(($(now)-t0)) version=$(git --version)"
else
  log "GIT_ALREADY version=$(git --version)"
fi

git config --global pack.threads 1
git config --global pack.windowMemory 16m
git config --global pack.deltaCacheSize 8m
git config --global http.version HTTP/1.1
git config --global http.lowSpeedLimit 1000
git config --global http.lowSpeedTime 120

REPO=/data/repack/workerd

# Drop the unfinished full clone from the previous job (same data disk).
if [ -f /data/repack/clone.done ]; then
  log "CLONE_SKIP already done mode=$(cat /data/repack/clone.mode)"
  echo "done" > /data/repack/phase
  sample
  exit 0
fi
# A leftover in-progress tree would confuse a fresh clone into the same path.
rm -rf "$REPO"

try_clone() {
  mode="$1"
  limit="$2"
  shift 2
  echo "$mode" > /data/repack/clone.mode
  echo "clone:$mode" > /data/repack/phase
  : > /data/repack/clone.out
  rm -rf "$REPO"
  t0=$(now)
  log "CLONE_START mode=$mode limit=${limit}s t=$t0 argv=$*"
  sample
  # --progress on stderr (CR updates); keep a raw log the sampler tails.
  set +e
  git clone --progress "$@" https://github.com/cloudflare/workerd.git "$REPO" > /data/repack/clone.out 2>&1 &
  gid=$!
  # Watchdog: kill if it overruns the mode budget (20 min wall fallback).
  while kill -0 "$gid" 2>/dev/null; do
    elapsed=$(( $(now) - t0 ))
    if [ "$elapsed" -ge "$limit" ]; then
      log "CLONE_TIMEOUT mode=$mode sec=$elapsed; killing git $gid"
      kill "$gid" 2>/dev/null || true
      sleep 2
      kill -9 "$gid" 2>/dev/null || true
      wait "$gid" 2>/dev/null || true
      echo "timeout:$mode" > /data/repack/phase
      sample
      set -e
      return 1
    fi
    sleep 5
  done
  wait "$gid"
  rc=$?
  set -e
  t1=$(now)
  if [ "$rc" -eq 0 ]; then
    log "CLONE_OK mode=$mode sec=$((t1-t0))"
    printf '%s\n' "$mode" > /data/repack/clone.mode
    printf '%s\n' "$((t1-t0))" > /data/repack/clone.sec
    git -C "$REPO" count-objects -vH | tee /data/repack/count-after-clone.txt | tee -a "$LOG" >&3
    git -C "$REPO" rev-parse --is-shallow-repository | tee /data/repack/shallow.txt >/dev/null
    # rev-list --count can be slow on large histories; still record it.
    git -C "$REPO" rev-list --count HEAD > /data/repack/commits.txt || echo "?" > /data/repack/commits.txt
    log "SHALLOW=$(cat /data/repack/shallow.txt) COMMITS=$(cat /data/repack/commits.txt)"
    du -sh "$REPO" "$REPO/.git" | tee /data/repack/du-after-clone.txt | tee -a "$LOG" >&3
    ls -lh "$REPO/.git/objects/pack/" 2>/dev/null | tee /data/repack/packs-after-clone.txt | tee -a "$LOG" >&3 || true
    echo "done" > /data/repack/phase
    touch /data/repack/clone.done
    sample
    return 0
  fi
  log "CLONE_FAIL mode=$mode sec=$((t1-t0)) rc=$rc"
  echo "fail:$mode" > /data/repack/phase
  sample
  return 1
}

# Full history did not finish in ~14 of the 20 min wall (index-pack/checkout still going).
# Fall back to blobless (keeps commit/tree history) then a bounded shallow clone.
if try_clone "filter=blob:none" 720 --filter=blob:none --progress \
  || try_clone "depth=200" 600 --depth=200 --progress; then
  log "GUEST_CLONE_DONE t=$(now) mode=$(cat /data/repack/clone.mode) sec=$(cat /data/repack/clone.sec)"
  echo "===== SUMMARY ====="
  cat /data/repack/clone.mode /data/repack/clone.sec /data/repack/count-after-clone.txt
  exit 0
fi

log "CLONE_ALL_FAILED"
echo "failed" > /data/repack/phase
sample
exit 3
