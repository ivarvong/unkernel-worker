#!/bin/sh
# git repack of the already-cloned workerd tree, with a 20s sampler (swap/mem/disk).
set -eu
if command -v sudo >/dev/null 2>&1; then
  sudo install -d -o user -g user /data/repack /data/repack/home
else
  mkdir -p /data/repack /data/repack/home
fi
export HOME=/data/repack/home
export GIT_TERMINAL_PROMPT=0
LOG=/data/repack/repack.log
touch "$LOG" /data/repack/repack-progress.jsonl
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }
json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' ' ' | cut -c1-400; }

echo "repack" > /data/repack/phase
sample() {
  ts=$(now)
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
  gitps=$(ps 2>/dev/null | grep ' git\|pack-objects\|git-repack' | grep -v grep || true)
  line=$(printf '{"ts":%s,"phase":"%s","du_repo":%s,"du_git":%s,"du_pack":%s,"mem_total_kb":%s,"mem_free_kb":%s,"mem_avail_kb":%s,"swap_total_kb":%s,"swap_free_kb":%s,"swap_used_kb":%s,"loadavg":"%s","df":"%s","objects":"%s","gitps":"%s"}' \
    "$ts" "$(json_str "$phase")" "${du_repo:-0}" "${du_git:-0}" "${du_pack:-0}" \
    "${mem_total:-0}" "${mem_free:-0}" "${mem_avail:-0}" \
    "${swap_total:-0}" "${swap_free:-0}" "${swap_used:-0}" \
    "$(json_str "$loadavg")" "$(json_str "$df")" "$(json_str "$objects")" "$(json_str "$gitps")")
  printf 'PROGRESS_JSON %s\n' "$line" | tee -a /data/repack/repack-progress.jsonl "$LOG" >&3
}

sample
(
  while sleep 20; do sample; done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT INT TERM

REPO=/data/repack/workerd
if [ ! -d "$REPO/.git" ]; then
  log "NO_REPO $REPO"
  exit 4
fi

log "REPACK_PRE t=$(now) mode=$(cat /data/repack/clone.mode 2>/dev/null || echo unknown)"
git -C "$REPO" count-objects -vH | tee /data/repack/count-before-repack.txt | tee -a "$LOG" >&3
free -m | tee /data/repack/free-before-repack.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-before-repack.txt || true
cat /proc/swaps > /data/repack/swaps-before-repack.txt || true

do_repack() {
  label="$1"
  shift
  echo "repack:$label" > /data/repack/phase
  t0=$(now)
  log "REPACK_START label=$label t=$t0 args=$*"
  sample
  set +e
  git -C "$REPO" \
    -c pack.threads=1 \
    -c pack.windowMemory=16m \
    -c pack.deltaCacheSize=8m \
    repack "$@"
  rc=$?
  set -e
  t1=$(now)
  log "REPACK_END label=$label sec=$((t1-t0)) rc=$rc"
  printf '%s\n' "$((t1-t0))" > /data/repack/${label}.sec
  printf '%s\n' "$rc" > /data/repack/${label}.rc
  git -C "$REPO" count-objects -vH | tee /data/repack/count-after-${label}.txt | tee -a "$LOG" >&3
  ls -lh "$REPO/.git/objects/pack/" | tee /data/repack/packs-after-${label}.txt | tee -a "$LOG" >&3
  du -sh "$REPO/.git" | tee /data/repack/du-after-${label}.txt | tee -a "$LOG" >&3
  free -m | tee /data/repack/free-after-${label}.txt | tee -a "$LOG" >&3 || true
  cat /proc/meminfo > /data/repack/meminfo-after-${label}.txt || true
  cat /proc/swaps > /data/repack/swaps-after-${label}.txt || true
  sample
  if [ "$rc" -eq 0 ]; then
    touch /data/repack/${label}.done
    return 0
  fi
  return "$rc"
}

do_repack standard -a -d
if [ -f /data/repack/standard.done ]; then
  if ! do_repack aggressive -a -d -f --depth=50 --window=250; then
    log "AGGRESSIVE_FAILED rc=$(cat /data/repack/aggressive.rc 2>/dev/null || echo '?') (recorded; not fatal)"
  fi
fi

echo "done" > /data/repack/phase
sample
log "REPACK_DONE t=$(now) standard_sec=$(cat /data/repack/standard.sec) standard_rc=$(cat /data/repack/standard.rc) aggressive_sec=$(cat /data/repack/aggressive.sec 2>/dev/null || echo na) aggressive_rc=$(cat /data/repack/aggressive.rc 2>/dev/null || echo na)"
echo "===== SUMMARY ====="
echo "--- before ---"
cat /data/repack/count-before-repack.txt
echo "--- standard ---"
cat /data/repack/standard.sec /data/repack/standard.rc /data/repack/count-after-standard.txt
if [ -f /data/repack/count-after-aggressive.txt ]; then
  echo "--- aggressive ---"
  cat /data/repack/aggressive.sec /data/repack/aggressive.rc /data/repack/count-after-aggressive.txt
fi
