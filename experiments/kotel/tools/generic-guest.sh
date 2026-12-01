#!/bin/sh
# generic-guest.sh: plain HTTP servers in the guest (busybox httpd, forking per connection; node:http, one
# event loop), each hit a few times, some with a caller's traceparent. Prints what it did.
set -u
sudo apk add -q busybox-extras >/dev/null 2>&1 || echo "apk busybox-extras failed"
mkdir -p /tmp/www; echo hello > /tmp/www/index.html
dd if=/dev/urandom of=/tmp/www/big.bin bs=1024 count=512 2>/dev/null
/usr/sbin/httpd -p 8080 -h /tmp/www && echo "httpd up"
cat > /tmp/s.js <<'JS'
const http = require("http"), fs = require("fs"), net = require("net");
http.createServer((req, res) => {
  if (req.url.startsWith("/slow")) return setTimeout(() => { res.end("slow\n"); }, 120);
  if (req.url.startsWith("/file")) { const b = fs.readFileSync("/tmp/www/big.bin"); fs.writeFileSync("/tmp/out.bin", b); fs.fsyncSync(fs.openSync("/tmp/out.bin", "r+")); return res.end(`read ${b.length}\n`); }
  if (req.url.startsWith("/proxy")) { return http.get("http://127.0.0.1:8080/index.html", (r) => { let n = 0; r.on("data", (d) => n += d.length); r.on("end", () => res.end(`proxied ${r.statusCode} ${n}\n`)); }); }
  if (req.url.startsWith("/boom")) { res.statusCode = 503; return res.end("down\n"); }
  res.end("hi\n");
}).listen(8081, () => console.log("node up"));
JS
(PATH=$HOME/.local/bin:/usr/lib/kw/bin:$PATH node /tmp/s.js > /tmp/node.log 2>&1 &)
i=0; while [ $i -lt 240 ] && ! grep -q "node up" /tmp/node.log 2>/dev/null; do sleep 1; i=$((i+1)); done; cat /tmp/node.log | tail -2
TP=00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
for u in 8080/index.html 8080/big.bin 8080/missing; do wget -q -O /dev/null --header "traceparent: $TP" http://127.0.0.1:$u; echo "busybox $u rc=$?"; done
for u in 8081/ 8081/slow 8081/file 8081/proxy 8081/boom; do wget -q -O /dev/null --header "X-Forwarded-For: 203.0.113.7" http://127.0.0.1:$u; echo "node $u rc=$?"; done
wget -q -O /dev/null --header "traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" http://127.0.0.1:8081/proxy; echo "node proxy+tp rc=$?"
sleep 1
