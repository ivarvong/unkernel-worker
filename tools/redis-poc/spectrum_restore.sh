#!/bin/bash
# Restore ssh.softref.com Spectrum app from the 0600 backup. No secrets.
set -euo pipefail
export PATH="/home/box/.local/node24/bin:/home/box/.local/bin:$PATH"
ZONE=d6a9cbd57bd82c92fb0e153547e195ab
APP=905665e8ad27446a9442fb8aba317684
BODY='{"dns":{"type":"CNAME","name":"ssh.softref.com"},"protocol":"tcp/22","traffic_type":"worker","origin_worker_id":"4d55bed42c7f46a1bc9e51bf870ec278"}'
echo "RESTORE begin $(date --iso-8601=seconds)" >&2
cf spectrum apps update "$APP" -z "$ZONE" --body "$BODY"
echo "RESTORE update exit $? $(date --iso-8601=seconds)" >&2
cf spectrum apps get "$APP" -z "$ZONE"
