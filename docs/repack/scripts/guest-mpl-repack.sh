#!/bin/sh
# Production guest: git repack -a -d only of the already-cloned ivarvong/mpl tree.
set -eu
if command -v sudo >/dev/null 2>&1; then
  sudo install -d -o user -g user /data/mpl /data/mpl/home
else
  mkdir -p /data/mpl /data/mpl/home
fi
export HOME=/data/mpl/home
export GIT_TERMINAL_PROMPT=0
LOG=/data/mpl/repack.log
touch "$LOG" /data/mpl/repack-progress.jsonl
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }
json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' ' ' | cut -c1-400; }
vmf() { awk -v k="$1" '$1==k {print $2}' /proc/vmstat 2>/dev/null || echo 0; }

echo "repack:standard" > /data/mpl/phase

sample() {
  ts=$(now)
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
  pgpgin=$(vmf pgpgin); pgpgout=$(vmf pgpgout)
  pswpin=$(vmf pswpin); pswpout=$(vmf pswpout)
  pgfault=$(vmf pgfault); pgmajfault=$(vmf pgmajfault)
  line=$(printf '{"ts":%s,"site":"prod","repo":"ivarvong/mpl","phase":"%s","du_repo":%s,"du_git":%s,"du_pack":%s,"mem_total_kb":%s,"mem_free_kb":%s,"mem_avail_kb":%s,"swap_total_kb":%s,"swap_free_kb":%s,"swap_used_kb":%s,"pgpgin":%s,"pgpgout":%s,"pswpin":%s,"pswpout":%s,"pgfault":%s,"pgmajfault":%s,"loadavg":"%s","df":"%s","objects":"%s","gitps":"%s"}' \
    "$ts" "$(json_str "$phase")" \
    "${du_repo:-0}" "${du_git:-0}" "${du_pack:-0}" \
    "${mem_total:-0}" "${mem_free:-0}" "${mem_avail:-0}" \
    "${swap_total:-0}" "${swap_free:-0}" "${swap_used:-0}" \
    "${pgpgin:-0}" "${pgpgout:-0}" "${pswpin:-0}" "${pswpout:-0}" \
    "${pgfault:-0}" "${pgmajfault:-0}" \
    "$(json_str "$loadavg")" "$(json_str "$df")" "$(json_str "$objects")" "$(json_str "$gitps")")
  printf 'PROGRESS_JSON %s\n' "$line" | tee -a /data/mpl/repack-progress.jsonl "$LOG" >&3
}

sample
(
  while sleep 5; do sample; done
) &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT INT TERM

REPO=/data/mpl/mpl
if [ ! -d "$REPO/.git" ]; then
  log "NO_REPO $REPO"
  exit 4
fi

log "MPL_REPACK_PRE t=$(now) mode=$(cat /data/mpl/clone.mode 2>/dev/null || echo unknown) git=$(git --version)"
git -C "$REPO" count-objects -vH | tee /data/mpl/count-before-repack.txt | tee -a "$LOG" >&3
free -m | tee /data/mpl/free-before-repack.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/mpl/meminfo-before-repack.txt || true
cat /proc/vmstat > /data/mpl/vmstat-before-repack.txt || true
sample

t0=$(now)
log "REPACK_START label=standard t=$t0 args=-a -d"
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
printf '%s\n' "$((t1-t0))" > /data/mpl/standard.sec
printf '%s\n' "$rc" > /data/mpl/standard.rc
git -C "$REPO" count-objects -vH | tee /data/mpl/count-after-standard.txt | tee -a "$LOG" >&3
ls -lh "$REPO/.git/objects/pack/" | tee /data/mpl/packs-after-standard.txt | tee -a "$LOG" >&3
du -sh "$REPO/.git" | tee /data/mpl/du-after-standard.txt | tee -a "$LOG" >&3
free -m | tee /data/mpl/free-after-standard.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/mpl/meminfo-after-standard.txt || true
cat /proc/vmstat > /data/mpl/vmstat-after-standard.txt || true
sample
if [ "$rc" -eq 0 ]; then
  touch /data/mpl/standard.done
else
  echo "fail:standard" > /data/mpl/phase
  sample
  exit "$rc"
fi
echo "done" > /data/mpl/phase
sample
log "MPL_REPACK_DONE t=$(now) standard_sec=$(cat /data/mpl/standard.sec) standard_rc=$(cat /data/mpl/standard.rc)"
echo "===== SUMMARY ====="
echo "--- before ---"
cat /data/mpl/count-before-repack.txt
echo "--- standard ---"
cat /data/mpl/standard.sec /data/mpl/standard.rc /data/mpl/count-after-standard.txt
