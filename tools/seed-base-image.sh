#!/bin/bash
# SPDX-License-Identifier: MIT
# tools/seed-base-image.sh <bucket> [--local]: put the pinned base images (src/base-image.ts IMAGES) into the
# Worker's GOLDEN bucket at base/sha256/<hex>, then read each back and check its sha256.
# Each image is downloaded from its upstream URL and checked against the pin first; nothing unverified is uploaded.
# --local writes the local R2 simulation of `cf dev` (run from the directory that holds the dev config) instead.
# Optional: a Worker with an empty bucket fills it itself on its first boot (upstream, verified, then one put).
set -euo pipefail
cd "$(dirname "$0")/.."
BUCKET=${1:?usage: tools/seed-base-image.sh <bucket> [--local]}
WHERE=--remote; [ "${2:-}" = --local ] && WHERE=--local
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
size() { wc -c < "$1" | tr -d ' '; }
W=$(mktemp -d "${TMPDIR:-/tmp}/seed-base-image.XXXXXX"); trap 'rm -rf "$W"' EXIT
RELEASE=$(sed -n 's/^const RELEASE = "\(.*\)";$/\1/p' src/base-image.ts)
# name sha256 size url, one line per IMAGES entry (the url's ${RELEASE} expanded).
node -e '
	const s = require("fs").readFileSync("src/base-image.ts", "utf8");
	for (const m of s.matchAll(/"([^"]+)": \{\s*sha256: "([0-9a-f]{64})",\s*size: (\d+),\s*url: `([^`]+)`/g)) console.log(m[1], m[2], m[3], m[4].replace("${RELEASE}", process.argv[1]));
' "$RELEASE" > "$W/images"
[ -s "$W/images" ] || { echo "no images parsed from src/base-image.ts" >&2; exit 1; }
while read -r name sha sz url; do
	curl -fsSL -o "$W/img" "$url"
	[ "$(sha256 "$W/img")" = "$sha" ] && [ "$(size "$W/img")" = "$sz" ] || { echo "$name: upstream $url does not match the pin ($sha, $sz bytes)" >&2; exit 1; }
	npx wrangler r2 object put "$BUCKET/base/sha256/$sha" --file "$W/img" --content-type application/octet-stream $WHERE >/dev/null
	npx wrangler r2 object get "$BUCKET/base/sha256/$sha" --file "$W/back" $WHERE >/dev/null
	[ "$(sha256 "$W/back")" = "$sha" ] || { echo "$name: read back from $BUCKET does not match $sha" >&2; exit 1; }
	echo "$name: $BUCKET/base/sha256/$sha ok ($sz bytes)"
done < "$W/images"
