#!/bin/sh
cat /lx/cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt; apk add -q --no-cache time >/dev/null 2>&1
cd /lx/bb; uname -m
for n in 1 2 3; do ./bench32.a64 | sed "s/^/LXB n=$n /"; ./lua.a64 -e "$(cat b32.lua)" | sed "s/^/LXL n=$n /"; done
/usr/bin/time -v ./bench32.a64 2>&1 | grep "Maximum resident" | sed 's/^/RSS bench32 /'
/usr/bin/time -v ./lua.a64 -e "$(cat b32.lua)" 2>&1 | grep "Maximum resident" | sed 's/^/RSS lua /'
