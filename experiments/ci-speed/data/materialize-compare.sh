#!/bin/sh
# runs inside node:24-bookworm-slim: compare.sh <name>   (needs /w/<name>-lock.json, -package.json, <name>.tar)
set -e
n=$1
mkdir -p /app /ours && cd /app
cp /w/$n-lock.json package-lock.json && cp /w/$n-package.json package.json
[ -f /w/$n-ws.tgz ] && tar -xzf /w/$n-ws.tgz
s=$(date +%s.%N)
npm ci --ignore-scripts --os=linux --cpu=arm64 --no-audit --no-fund --loglevel=error > /w/$n-npm.log 2>&1
e=$(date +%s.%N)
echo "npm_ci_wall_s $(echo "$e - $s" | bc 2>/dev/null || node -e "console.log($e-$s)")" > /w/$n-npm.time
node /w/manifest.mjs /app > /w/$n-npm.manifest
cd /ours && tar -xf /w/$n.tar
node /w/manifest.mjs /ours > /w/$n-ours.manifest
