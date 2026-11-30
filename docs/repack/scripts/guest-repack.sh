#!/bin/sh
# Clone cloudflare/workerd and git-repack it inside the unkernel guest.
# Sized for 96 MiB RAM + swap: pack.threads=1, pack.windowMemory=16m.
# Resumable (markers under /data/repack) so a /job hop replay is safe.
set -eu
# Jobs run as user; /data itself is not writable. /data/job is.
# Also used by /run (often root): sudo -n if present, else mkdir as current user.
if command -v sudo >/dev/null 2>&1; then
  sudo install -d -o user -g user /data/repack /data/repack/home
else
  mkdir -p /data/repack /data/repack/home
fi
LOG=/data/repack/guest.log
export HOME=/data/repack/home
export GIT_TERMINAL_PROMPT=0
# Log to disk and to stdout (/run captures stdout).
touch "$LOG"
exec 3>&1
log() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }
now() { date +%s; }

log "GUEST_START t=$(now) host=$(hostname 2>/dev/null || true) uname=$(uname -a)"
free -m | tee /data/repack/free-start.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-start.txt || true
cat /proc/swaps > /data/repack/swaps-start.txt || true
df -h /data | tee /data/repack/df-start.txt | tee -a "$LOG" >&3 || true

if ! command -v git >/dev/null 2>&1; then
  log "APK_GIT_START t=$(now)"
  t0=$(now)
  # git is in Alpine main.
  if ! sudo apk add --no-cache git ca-certificates; then
    log "APK_GIT_FAIL sec=$(($(now)-t0))"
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

try_clone() {
  mode="$1"
  shift
  if [ -f /data/repack/clone.done ]; then
    log "CLONE_SKIP already done mode=$(cat /data/repack/clone.mode 2>/dev/null || echo ?)"
    return 0
  fi
  rm -rf "$REPO"
  t0=$(now)
  log "CLONE_START mode=$mode t=$t0 argv=$*"
  set +e
  git clone "$@" https://github.com/cloudflare/workerd.git "$REPO"
  rc=$?
  set -e
  t1=$(now)
  if [ "$rc" -eq 0 ]; then
    log "CLONE_OK mode=$mode sec=$((t1-t0))"
    printf '%s\n' "$mode" > /data/repack/clone.mode
    printf '%s\n' "$((t1-t0))" > /data/repack/clone.sec
    git -C "$REPO" count-objects -vH | tee /data/repack/count-after-clone.txt | tee -a "$LOG" >&3
    git -C "$REPO" rev-parse --is-shallow-repository | tee /data/repack/shallow.txt >/dev/null
    git -C "$REPO" rev-list --count HEAD | tee /data/repack/commits.txt | tee -a "$LOG" >&3
    log "SHALLOW=$(cat /data/repack/shallow.txt) COMMITS=$(cat /data/repack/commits.txt)"
    du -sh "$REPO" "$REPO/.git" | tee /data/repack/du-after-clone.txt | tee -a "$LOG" >&3
    ls -lh "$REPO/.git/objects/pack/" | tee /data/repack/packs-after-clone.txt | tee -a "$LOG" >&3
    touch /data/repack/clone.done
    return 0
  fi
  log "CLONE_FAIL mode=$mode sec=$((t1-t0)) rc=$rc"
  return 1
}

if [ ! -f /data/repack/clone.done ]; then
  try_clone full \
    || try_clone filter=blob:none --filter=blob:none \
    || try_clone depth=200 --depth=200 \
    || { log "CLONE_ALL_FAILED"; exit 3; }
fi

if [ "${CLONE_ONLY:-}" = "1" ]; then
  log "CLONE_ONLY set; skipping repack"
  echo "===== SUMMARY ====="
  cat /data/repack/clone.mode /data/repack/clone.sec /data/repack/count-after-clone.txt
  exit 0
fi

free -m | tee /data/repack/free-before-repack.txt | tee -a "$LOG" >&3 || true
cat /proc/meminfo > /data/repack/meminfo-before-repack.txt || true
cat /proc/swaps > /data/repack/swaps-before-repack.txt || true

do_repack() {
  label="$1"
  shift
  marker=/data/repack/${label}.done
  if [ -f "$marker" ]; then
    log "REPACK_SKIP label=$label already done"
    return 0
  fi
  t0=$(now)
  log "REPACK_START label=$label t=$t0 args=$*"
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
  if [ "$rc" -eq 0 ]; then
    touch "$marker"
    return 0
  fi
  return "$rc"
}

do_repack standard -a -d
# Aggressive variant if the standard pack succeeded and there is still room.
if [ -f /data/repack/standard.done ]; then
  if ! do_repack aggressive -a -d -f --depth=50 --window=250; then
    log "AGGRESSIVE_FAILED rc=$(cat /data/repack/aggressive.rc 2>/dev/null || echo '?') (recorded; not fatal)"
  fi
fi

log "GUEST_DONE t=$(now) mode=$(cat /data/repack/clone.mode) clone_sec=$(cat /data/repack/clone.sec) standard_sec=$(cat /data/repack/standard.sec) standard_rc=$(cat /data/repack/standard.rc) aggressive_sec=$(cat /data/repack/aggressive.sec 2>/dev/null || echo na) aggressive_rc=$(cat /data/repack/aggressive.rc 2>/dev/null || echo na)"
# Repeat a short summary at the end for the /run stdout tail.
echo "===== SUMMARY ====="
cat /data/repack/clone.mode /data/repack/clone.sec /data/repack/count-after-clone.txt
echo "--- standard ---"
cat /data/repack/standard.sec /data/repack/standard.rc /data/repack/count-after-standard.txt
if [ -f /data/repack/count-after-aggressive.txt ]; then
  echo "--- aggressive ---"
  cat /data/repack/aggressive.sec /data/repack/aggressive.rc /data/repack/count-after-aggressive.txt
fi
