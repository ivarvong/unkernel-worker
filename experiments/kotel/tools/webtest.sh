#!/bin/bash
# webtest.sh: the inbound path. Import the golden into ot-web, make /data/web/start.sh run wp-serve.sh, then
# browse /vm/ot-web/http/ through the Worker with a caller's traceparent and X-Forwarded-For (the proxy sets its
# own XFF from cf-connecting-ip), and list what Jaeger got.
S=$S
BASE=http://127.0.0.1:8975; tok=$(grep '^RUN_TOKEN=' $S/kotel/cf-worker/dev-local/.dev.vars | cut -d= -f2)
curl -sS --noproxy '*' -m 900 -X POST "$BASE/disk/ot-web/import/wp-7.1.5-p1000-s1" -H "authorization: Bearer $tok" | head -c 300; echo
curl -sS --noproxy '*' -m 600 -X POST "$BASE/run/ot-web" -H "authorization: Bearer $tok" -H 'content-type: application/json' \
  --data '{"memoryMiB":128,"timeoutSec":300,"outMax":2000,"cmds":["sudo mkdir -p /data/web && printf \"#!/bin/sh\\nWP_SWAP=512M sh /data/wp/bin/wp-serve.sh\\n\" | sudo tee /data/web/start.sh && printf \"#!/bin/sh\\nsh /data/wp/bin/wp-stop.sh\\n\" | sudo tee /data/web/stop.sh"]}' | head -c 400; echo
for i in 1 2 3 4; do
  tp="00-$(openssl rand -hex 16)-$(openssl rand -hex 8)-01"
  t0=$(date +%s.%N)
  code=$(curl -sS --noproxy '*' -m 900 -o /dev/null -w '%{http_code}' "$BASE/vm/ot-web/http/?p=$i" -H "authorization: Bearer $tok" -H "traceparent: $tp" -H "cf-connecting-ip: 198.51.100.$i")
  echo "req $i $tp -> $code in $(echo "$(date +%s.%N) - $t0" | bc) s"
done
