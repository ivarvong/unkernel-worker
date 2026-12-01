#!/bin/bash
# SPDX-License-Identifier: MIT
# Run commands in a VM on a persistent disk (the Worker's POST /run/<vm>).
#   URL=https://unkernel.<your-subdomain>.workers.dev RUN_TOKEN=... tools/run.sh b1 72 "sudo apk add git" "git --version"
# Same <vm> = same disk. One request at a time per <vm>: each boots a kernel on that disk.
set -euo pipefail
vm=$1; mem=$2; shift 2
body=$(node -e 'console.log(JSON.stringify({ memoryMiB: Number(process.argv[1]), cmds: process.argv.slice(2) }))' "$mem" "$@")
curl -sS -X POST "${URL:?set URL}/run/$vm" -H "authorization: Bearer ${RUN_TOKEN:?set RUN_TOKEN}" -H "content-type: application/json" --data "$body"
echo
