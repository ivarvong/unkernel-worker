#!/bin/bash
cd "$(dirname "$0")"
for r in 1 2 3; do ./pr.py run kwn64 b-ijq-$r "true" "cd /tmp && /usr/bin/jq . /data/b/payload-1mb.json | /usr/bin/sha256sum | cut -c1-16"; done
