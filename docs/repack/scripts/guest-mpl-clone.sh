#!/bin/sh
# Production guest: FULL clone of github.com/ivarvong/mpl (blobs included).
# Standard pack is a separate job so kprof can cover the pack hop on a fresh boot.
set -eu
if command -v sudo >/dev/null 2>&1; then
  sudo install -d -o user -g user /data/mpl /data/mpl/home
else
  mkdir -p /data/mpl /data/mpl/home
fi
export HOME=/data/mpl/home
export GIT_TERMINAL_PROMPT=0
LOG=/data/mpl/guest.log
touch "$LOG" /data/mpl/progress.jsonl
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }
json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' ' ' | cut -c1-400; }
vmf() { awk -v k="$1" '$1==k {print $2}' /proc/vmstat 2>/dev/null || echo 0; }

echo "full" > /data/mpl/clone.mode
echo "init" > /data/mpl/phase
: > /data/mpl/clone.out

sample() {
  ts=$(now)
  mode=$(cat /data/mpl/clone.mode 2>/dev/null || echo unknown)
  phase=$(cat /data/mpl/phase 2>/dev/null || echo unknown)
  repo=/data/mpl/mpl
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
  gitprog=$(tr '\r' '\n' < /data/mpl/clone.out 2>/dev/null | grep -E 'Receiving|Resolving|Counting|Compressing|Updating|Checking|Filtering|Writing|Enumerating|done' | tail -n 1 || true)
  pgpgin=$(vmf pgpgin); pgpgout=$(vmf pgpgout)
  pswpin=$(vmf pswpin); pswpout=$(vmf pswpout)
  pgfault=$(vmf pgfault); pgmajfault=$(vmf pgmajfault)
  line=$(printf '{"ts":%s,"site":"prod","repo":"ivarvong/mpl","clone_mode":"%s","phase":"%s","du_repo":%s,"du_git":%s,"du_pack":%s,"mem_total_kb":%s,"mem_free_kb":%s,"mem_avail_kb":%s,"swap_total_kb":%s,"swap_free_kb":%s,"swap_used_kb":%s,"pgpgin":%s,"pgpgout":%s,"pswpin":%s,"pswpout":%s,"pgfault":%s,"pgmajfault":%s,"loadavg":"%s","df":"%s","objects":"%s","git_progress":"%s","gitps":"%s"}' \
    "$ts" "$(json_str "$mode")" "$(json_str "$phase")" \
    "${du_repo:-0}" "${du_git:-0}" "${du_pack:-0}" \
    "${mem_total:-0}" "${mem_free:-0}" "${mem_avail:-0}" \
    "${swap_total:-0}" "${swap_free:-0}" "${swap_used:-0}" \
    "${pgpgin:-0}" "${pgpgout:-0}" "${pswpin:-0}" "${pswpout:-0}" \
    "${pgfault:-0}" "${pgmajfault:-0}" \
    "$(json_str "$loadavg")" "$(json_str "$df")" "$(json_str "$objects")" \
    "$(json_str "$gitprog")" "$(json_str "$gitps")")
  printf 'PROGRESS_JSON %s\n' "$line" | tee -a /data/mpl/progress.jsonl "$LOG" >&3
}

sample
(
  while sleep 5; do sample; done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT INT TERM

log "MPL_CLONE_START t=$(now) host=$(hostname 2>/dev/null || true) uname=$(uname -a)"
free -m | tee /data/mpl/free-start.txt | tee -a "$LOG" >&3 || true
df -h /data | tee /data/mpl/df-start.txt | tee -a "$LOG" >&3 || true

if ! command -v git >/dev/null 2>&1; then
  echo "apk" > /data/mpl/phase
  log "APK_GIT_START t=$(now)"
  t0=$(now)
  if ! sudo apk add --no-cache git ca-certificates; then
    log "APK_GIT_FAIL sec=$(($(now)-t0))"
    echo "apk-failed" > /data/mpl/phase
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

REPO=/data/mpl/mpl
if [ -f /data/mpl/clone.done ]; then
  log "CLONE_SKIP already done sec=$(cat /data/mpl/clone.sec 2>/dev/null || echo ?)"
  echo "done" > /data/mpl/phase
  sample
  exit 0
fi

echo "full" > /data/mpl/clone.mode
echo "clone:full" > /data/mpl/phase
: > /data/mpl/clone.out
rm -rf "$REPO"
t0=$(now)
log "CLONE_START mode=full t=$t0 url=https://github.com/ivarvong/mpl.git"
sample
set +e
git clone --progress https://github.com/ivarvong/mpl.git "$REPO" > /data/mpl/clone.out 2>&1
rc=$?
set -e
t1=$(now)
log "CLONE_END mode=full sec=$((t1-t0)) rc=$rc"
printf '%s\n' "$((t1-t0))" > /data/mpl/clone.sec
printf '%s\n' "$rc" > /data/mpl/clone.rc
if [ "$rc" -ne 0 ]; then
  echo "fail:clone" > /data/mpl/phase
  sample
  # last lines of clone log
  tail -n 30 /data/mpl/clone.out | tee -a "$LOG" >&3 || true
  exit 3
fi
git -C "$REPO" count-objects -vH | tee /data/mpl/count-after-clone.txt | tee -a "$LOG" >&3
git -C "$REPO" rev-parse --is-shallow-repository | tee /data/mpl/shallow.txt >/dev/null
git -C "$REPO" rev-list --count HEAD > /data/mpl/commits.txt || echo "?" > /data/mpl/commits.txt
log "SHALLOW=$(cat /data/mpl/shallow.txt) COMMITS=$(cat /data/mpl/commits.txt)"
du -sh "$REPO" "$REPO/.git" | tee /data/mpl/du-after-clone.txt | tee -a "$LOG" >&3
ls -lh "$REPO/.git/objects/pack/" 2>/dev/null | tee /data/mpl/packs-after-clone.txt | tee -a "$LOG" >&3 || true
touch /data/mpl/clone.done
echo "done" > /data/mpl/phase
sample
log "MPL_CLONE_DONE t=$(now) clone_sec=$(cat /data/mpl/clone.sec) clone_rc=$(cat /data/mpl/clone.rc)"
echo "===== SUMMARY ====="
echo "--- clone ---"
cat /data/mpl/clone.mode /data/mpl/clone.sec /data/mpl/clone.rc /data/mpl/count-after-clone.txt /data/mpl/shallow.txt /data/mpl/commits.txt
