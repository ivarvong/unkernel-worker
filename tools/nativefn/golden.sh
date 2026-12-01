#!/bin/bash
# SPDX-License-Identifier: MIT
# golden.sh <golden name> [vm]: bake the guest git (build/nativefn/git, from build.sh) into a golden disk.
#   URL=http://127.0.0.1:<port> RUN_TOKEN=... tools/nativefn/golden.sh git-native
# Optional BASE=<golden> first resets the VM's disk to that golden. Then: PUT /run/<vm>/file writes the binary to
# /home/user/kwgit/git, one /run/ installs Alpine's git (for git-remote-https and fsck) and checks the binary, and
# POST /ci/golden/<name> exports the disk (needs the /ci routes: dev-local, or the CI Worker).
set -euo pipefail
name=${1:?golden name}; vm=${2:-nativefn-golden}
: "${URL:?set URL}" "${RUN_TOKEN:?set RUN_TOKEN}"
bin=$(cd "$(dirname "$0")/../.." && pwd)/build/nativefn/git
[ -f "$bin" ] || { echo "no $bin: run tools/nativefn/build.sh guest" >&2; exit 1; }
H=(-H "authorization: Bearer $RUN_TOKEN")
if [ -n "${BASE:-}" ]; then
	curl -fsS -X POST "$URL/ci/vm/$vm/prepare" "${H[@]}" -H 'content-type: application/json' --data "{\"golden\":\"$BASE\"}"; echo
fi
curl -fsS -X PUT "$URL/run/$vm/file?path=/home/user/kwgit/git" "${H[@]}" --data-binary @"$bin"; echo
cmd="sudo sed -i 's#^https://#http://#' /etc/apk/repositories && { command -v git >/dev/null || sudo apk add -q git; } && ln -sf /usr/libexec/git-core/git-remote-https /home/user/kwgit/git-remote-https && GIT_EXEC_PATH=/home/user/kwgit /home/user/kwgit/git version && sha256sum /home/user/kwgit/git"
printf '{"cmds":[%s],"memoryMiB":96}' "$(printf '%s' "$cmd" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')" |
	curl -fsS -X POST "$URL/run/$vm" "${H[@]}" -H 'content-type: application/json' --data @- | tail -1 | python3 -c 'import json,sys;d=json.load(sys.stdin);r=d["results"][0];print(r["code"],r["out"][-300:]);sys.exit(0 if r["code"]==0 and not d.get("failed") else 1)'
curl -fsS -X POST "$URL/ci/golden/$name" "${H[@]}" -H 'content-type: application/json' --data "{\"vm\":\"$vm\",\"replace\":true}"; echo
