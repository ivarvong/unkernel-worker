#!/bin/bash
# runone.sh <vm> <golden|-> <body.json> <out.json>: import the golden (unless -), POST /run/<vm>, save the reply.
K=$S/kfault
tok=$(cut -d= -f2 $K/cf-worker/dev-local/.dev.vars); B=http://127.0.0.1:8983
[ "$2" != - ] && curl -sS --noproxy '*' -m 900 -X POST $B/disk/$1/import/$2 -H "authorization: Bearer $tok" > /dev/null
curl -sS --noproxy '*' -m 4000 -X POST $B/run/$1 -H "authorization: Bearer $tok" -H 'content-type: application/json' --data @$3 | tr -d '\n' > $4
