#!/bin/bash
# bundle-vmhost.sh OUT: bundle src/vmhost.ts (the loaded VM isolate's main module) into one ESM file; prints its sha256.
set -e; cd "$(dirname "$0")/../.."
npx esbuild src/vmhost.ts --bundle --format=esm --platform=neutral --target=es2022 --main-fields=module,main \
  --external:cloudflare:workers --external:./kernel.wasm --external:./mods.js --external:node:* --log-level=warning --outfile="$1"
shasum -a 256 "$1" | cut -d' ' -f1
