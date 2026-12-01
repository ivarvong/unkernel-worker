#!/bin/bash
# smoke-on.sh [base] [vm]: kprof with profiling on (KPROF_PERIOD set): boot the web kernel, then the prof endpoints and their auth.
S=$S
B=${1:-http://127.0.0.1:8961}; VM=${2:-kpsmoke$RANDOM}
tok=$(grep '^RUN_TOKEN=' $S/kprof/cf-worker/dev-local/.dev.vars | cut -d= -f2)
fail=0; ok() { echo "PASS  $1"; }; bad() { echo "FAIL  $1"; fail=1; }
c=$(curl -sS --noproxy '*' -m 300 -o /dev/null -w '%{http_code}' "$B/vm/$VM/http/" -H "authorization: Bearer $tok"); [ "$c" = 502 ] || [ "$c" = 200 ] || [ "$c" = 404 ] && ok "web kernel booted (http $c, no server on :80 is fine)" || bad "web boot http $c"
# some guest work to sample: a command through /run/ would stop the web kernel, so use more http hits
for i in 1 2 3; do curl -sS --noproxy '*' -m 60 -o /dev/null "$B/vm/$VM/http/x$i" -H "authorization: Bearer $tok"; done
j=$(curl -sS --noproxy '*' -m 120 "$B/vm/$VM/prof.json" -H "authorization: Bearer $tok"); echo "$j" | grep -q '"samples":[1-9]' && ok "prof.json $j" || bad "prof.json $j"
c=$(curl -sS --noproxy '*' -m 120 -o $S/kprof-runs/smoke-on.svg -w '%{http_code} %{content_type} %{size_download}' "$B/vm/$VM/prof.svg?sec=60" -H "authorization: Bearer $tok"); case "$c" in "200 image/svg+xml"*) ok "prof.svg $c";; *) bad "prof.svg $c";; esac
n=$(curl -sS --noproxy '*' -m 120 "$B/vm/$VM/prof.folded" -H "authorization: Bearer $tok" | wc -l); [ "$n" -gt 3 ] && ok "prof.folded $n lines" || bad "prof.folded $n lines"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/$VM/prof.json"); [ "$c" = 401 ] && ok "no auth 401" || bad "no auth $c"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/$VM/prof.json?t=$tok"); [ "$c" = 401 ] && ok "?t= refused 401" || bad "?t= $c"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/$VM/prof.json" -H "authorization: Bearer wrong"); [ "$c" = 401 ] && ok "wrong bearer 401" || bad "wrong bearer $c"
key=$(printf '%s' "prof:$VM" | openssl dgst -sha256 -hmac "$tok" -binary | head -c 16 | xxd -p)
h=$(curl -sS --noproxy '*' -D - -o /dev/null "$B/vm/$VM/prof.json?v=$key")
echo "$h" | grep -q '^HTTP/1.1 303' && echo "$h" | grep -qi "set-cookie: ukp=$key; HttpOnly" && ! echo "$h" | grep -qi "^location:.*v=" && ok "view key ?v= -> 303 + HttpOnly cookie, key dropped from URL" || bad "view key: $h"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/$VM/prof.json" -H "cookie: ukp=$key"); [ "$c" = 200 ] && ok "cookie 200" || bad "cookie $c"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/other$VM/prof.json" -H "cookie: ukp=$key"); [ "$c" = 401 ] && ok "cookie for another vm 401" || bad "cookie other vm $c"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/$VM/prof.json?v=deadbeef"); [ "$c" = 401 ] && ok "bad view key 401" || bad "bad view key $c"
c=$(curl -sS --noproxy '*' -o /dev/null -w '%{http_code}' "$B/vm/nobody$VM/prof.json" -H "authorization: Bearer $tok"); [ "$c" = 404 ] && ok "vm not running 404" || bad "not running $c"
echo "smoke-on: $([ $fail = 0 ] && echo PASS || echo FAIL)"; exit $fail
