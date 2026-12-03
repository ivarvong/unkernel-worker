#!/bin/bash
# deploy/unkernel-mpl.sh: build with deploy/unkernel-mpl.config.ts (swapped in for the build) and deploy the bundle to
# unkernel-mpl with wrangler (deploy/wrangler.unkernel-mpl.json carries the same bindings). Account from the env.
set -euo pipefail
cd "$(dirname "$0")/.."
cp cloudflare.config.ts .cloudflare.config.ts.keep
trap 'mv .cloudflare.config.ts.keep cloudflare.config.ts' EXIT
cp deploy/unkernel-mpl.config.ts cloudflare.config.ts
npx cf build
python3 -c "import json;print(json.dumps(json.load(open('.cloudflare/output/v1/workers/default/worker.config.json')).get('exports'),indent=0)[:2000])" || true
[ "${BUILD_ONLY:-0}" = 1 ] && exit 0
npx wrangler deploy -c deploy/wrangler.unkernel-mpl.json
