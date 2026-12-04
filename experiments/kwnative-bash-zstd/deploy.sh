#!/bin/bash
# npm run check rc=0 gated deploy of unkernel-native
W=${W:?work folder for logs}; N=$1
cd "$(dirname "$0")/../.."
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN}"; export TMPDIR=$W/tmp
grep -q 'name: "unkernel-native"' cloudflare.config.ts || { echo "wrong worker name"; exit 3; }
npm run check > $W/check$N.log 2>&1 && npx cf deploy > $W/deploy$N.log 2>&1; echo "rc=$?"
