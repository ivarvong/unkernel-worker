#!/bin/bash
# suite1b.sh: one program per /run (so no run piles up wasm memories), client HTTP wall s; base = boot + install.sh only
cd "$(dirname "$0")"
A="sudo sh /data/wasm/install.sh >/dev/null"; P="export PATH=/data/wasm/lbin:\$PATH;"
JQ="cd /tmp && jq . /data/b/payload-1mb.json | /usr/bin/sha256sum | cut -c1-16"
TXX="rm -rf /tmp/x && mkdir /tmp/x && tar xzf /data/b/tree.tgz -C /tmp/x && (cd /tmp/x && find tree -type f | sort | xargs /usr/bin/sha256sum | /usr/bin/sha256sum | cut -c1-16)"
PREP="rm -rf /tmp/x && mkdir /tmp/x && /usr/bin/bsdtar xzf /data/b/tree.tgz -C /tmp/x"
TXC="tar czf /tmp/t2.tgz -C /tmp/x tree && ls -l /tmp/t2.tgz | cut -c30-45"
for r in 1 2 3; do
  ./pr.py run kwn64 b-base-$r "$A" "true"
  ./pr.py run kwn64 b-basep-$r "$A" "$PREP"
  ./pr.py run kwn64 b-sys0-$r "$A" "/data/wasm/test/syscost 0"
  ./pr.py run kwn64 b-sys2m-$r "$A" "/data/wasm/test/syscost 2000000"
  ./pr.py run kwn64 b-njq-$r "$A" "$P $JQ"
  ./pr.py run kwn64 b-ijq-$r "$A" "/usr/bin/$JQ"
  ./pr.py run kwn64 b-ntx-$r "$A" "$P $TXX"
  ./pr.py run kwn64 b-itx-$r "$A" "export PATH=/usr/bin:\$PATH; ${TXX//tar /bsdtar }"
  ./pr.py run kwn64 b-ntc-$r "$A" "$PREP" "$P $TXC"
  ./pr.py run kwn64 b-itc-$r "$A" "$PREP" "/usr/bin/bsdtar czf /tmp/t2.tgz -C /tmp/x tree && ls -l /tmp/t2.tgz | cut -c30-45"
done
