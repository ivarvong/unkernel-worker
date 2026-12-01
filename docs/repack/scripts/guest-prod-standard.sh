#!/bin/sh
# Production guest: blob:none clone of cloudflare/workerd, then `git repack -a -d` only.
# No aggressive pack. Emits PROGRESS_JSON every ~20s (swap, mem, pack size, vmstat I/O).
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
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }
json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' ' ' | cut -c1-400; }
vmf() { awk -v k="$1" '$1==k {print $2}' /proc/vmstat 2>/dev/null || echo 0; }

echo "init" > /data/repack/phase
echo "filter=blob:none" > /data/repack/clone.mode
: > /data/repack/clone.out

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
  gitps=$(ps 2>/dev/null | grep ' git\|pack-objects\|git-repack' | grep -v grep || true)
  gitprog=$(tr '\r' '\n' < /data/repack/clone.out 2>/dev/null | grep -E 'Receiving|Resolving|Counting|Compressing|Updating|Checking|Filtering|Writing|Enumerating|done' | tail -n 1 || true)
  pgpgin=$(vmf pgpgin); pgpgout=$(vmf pgpgout)
  pswpin=$(vmf pswpin); pswpout=$(vmf pswpout)
  pgfault=$(vmf pgfault); pgmajfault=$(vmf pgmajfault)
  diskstat=$(awk '$3 ~ /vda|vdb|sda|xvda|vd[a-z]/ {printf "%s r=%s rsec=%s w=%s wsec=%s; ", $3,$4,$6,$8,$10}' /proc/diskstats 2>/dev/null || true)
  line=$(printf '{"ts":%s,"site":"prod","clone_mode":"%s","phase":"%s","du_repo":%s,"du_git":%s,"du_pack":%s,"mem_total_kb":%s,"mem_free_kb":%s,"mem_avail_kb":%s,"swap_total_kb":%s,"swap_free_kb":%s,"swap_used_kb":%s,"pgpgin":%s,"pgpgout":%s,"pswpin":%s,"pswpout":%s,"pgfault":%s,"pgmajfault":%s,"loadavg":"%s","df":"%s","objects":"%s","git_progress":"%s","gitps":"%s","diskstat":"%s"}' \
    "$ts" "$(json_str "$mode")" "$(json_str "$phase")" \
    "${du_repo:-0}" "${du_git:-0}" "${du_pack:-0}" \
    "${mem_total:-0}" "${mem_free:-0}" "${mem_avail:-0}" \
    "${swap_total:-0}" "${swap_free:-0}" "${swap_used:-0}" \
    "${pgpgin:-0}" "${pgpgout:-0}" "${pswpin:-0}" "${pswpout:-0}" \
    "${pgfault:-0}" "${pgmajfault:-0}" \
    "$(json_str "$loadavg")" "$(json_str "$df")" "$(json_str "$objects")" \
    "$(json_str "$gitprog")" "$(json_str "$gitps")" "$(json_str "$diskstat")")
  printf 'PROGRESS_JSON %s\n' "$line" | tee -a /data/repack/progress.jsonl "$LOG" >&3
}

sample
(
  while sleep 20; do sample; done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT INT TERM

log "GUEST_PROD_START t=$(now) host=$(hostname 2>/dev/null || true) uname=$(uname -a)"
free -m | tee /data/repack/free-start.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-start.txt || true
cat /proc/vmstat > /data/repack/vmstat-start.txt || true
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

if [ ! -f /data/repack/clone.done ]; then
  echo "filter=blob:none" > /data/repack/clone.mode
  echo "clone:filter=blob:none" > /data/repack/phase
  : > /data/repack/clone.out
  rm -rf "$REPO"
  t0=$(now)
  log "CLONE_START mode=filter=blob:none t=$t0"
  sample
  set +e
  git clone --filter=blob:none --progress https://github.com/cloudflare/workerd.git "$REPO" > /data/repack/clone.out 2>&1
  rc=$?
  set -e
  t1=$(now)
  log "CLONE_END mode=filter=blob:none sec=$((t1-t0)) rc=$rc"
  printf '%s\n' "$((t1-t0))" > /data/repack/clone.sec
  printf '%s\n' "$rc" > /data/repack/clone.rc
  if [ "$rc" -ne 0 ]; then
    echo "fail:clone" > /data/repack/phase
    sample
    exit 3
  fi
  printf '%s\n' "filter=blob:none" > /data/repack/clone.mode
  git -C "$REPO" count-objects -vH | tee /data/repack/count-after-clone.txt | tee -a "$LOG" >&3
  git -C "$REPO" rev-parse --is-shallow-repository | tee /data/repack/shallow.txt >/dev/null
  git -C "$REPO" rev-list --count HEAD > /data/repack/commits.txt || echo "?" > /data/repack/commits.txt
  log "SHALLOW=$(cat /data/repack/shallow.txt) COMMITS=$(cat /data/repack/commits.txt)"
  du -sh "$REPO" "$REPO/.git" | tee /data/repack/du-after-clone.txt | tee -a "$LOG" >&3
  ls -lh "$REPO/.git/objects/pack/" 2>/dev/null | tee /data/repack/packs-after-clone.txt | tee -a "$LOG" >&3 || true
  cat /proc/vmstat > /data/repack/vmstat-after-clone.txt || true
  touch /data/repack/clone.done
  sample
else
  log "CLONE_SKIP already done sec=$(cat /data/repack/clone.sec 2>/dev/null || echo ?)"
fi

# Standard only.
echo "repack:standard" > /data/repack/phase
git -C "$REPO" count-objects -vH | tee /data/repack/count-before-repack.txt | tee -a "$LOG" >&3
free -m | tee /data/repack/free-before-repack.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-before-repack.txt || true
cat /proc/vmstat > /data/repack/vmstat-before-repack.txt || true
t0=$(now)
log "REPACK_START label=standard t=$t0 args=-a -d"
sample
set +e
git -C "$REPO" \
  -c pack.threads=1 \
  -c pack.windowMemory=16m \
  -c pack.deltaCacheSize=8m \
  repack -a -d
rc=$?
set -e
t1=$(now)
log "REPACK_END label=standard sec=$((t1-t0)) rc=$rc"
printf '%s\n' "$((t1-t0))" > /data/repack/standard.sec
printf '%s\n' "$rc" > /data/repack/standard.rc
git -C "$REPO" count-objects -vH | tee /data/repack/count-after-standard.txt | tee -a "$LOG" >&3
ls -lh "$REPO/.git/objects/pack/" | tee /data/repack/packs-after-standard.txt | tee -a "$LOG" >&3
du -sh "$REPO/.git" | tee /data/repack/du-after-standard.txt | tee -a "$LOG" >&3
free -m | tee /data/repack/free-after-standard.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-after-standard.txt || true
cat /proc/vmstat > /data/repack/vmstat-after-standard.txt || true
sample
if [ "$rc" -eq 0 ]; then
  touch /data/repack/standard.done
else
  echo "fail:standard" > /data/repack/phase
  sample
  exit "$rc"
fi

echo "done" > /data/repack/phase
sample
log "GUEST_PROD_DONE t=$(now) clone_sec=$(cat /data/repack/clone.sec) standard_sec=$(cat /data/repack/standard.sec) standard_rc=$(cat /data/repack/standard.rc)"
echo "===== SUMMARY ====="
echo "--- clone ---"
cat /data/repack/clone.mode /data/repack/clone.sec /data/repack/clone.rc /data/repack/count-after-clone.txt
echo "--- standard ---"
cat /data/repack/standard.sec /data/repack/standard.rc /data/repack/count-after-standard.txt
