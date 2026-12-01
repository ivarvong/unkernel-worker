# WordPress in production: exact commands

These go against the redeployed `unkernel`, which has the inbound route
`ANY /vm/<id>/http/<path>` → object `run-<id>`. Run them from `drops/wp/` on the host.

```sh
export BASE=https://unkernel.<account>.workers.dev          # the Worker URL the coordinator gives
export TOKEN_FILE=~/code/unkernel-worker/cf-worker/.env # holds RUN_TOKEN=...; never printed
H=host/wp-run.sh
tok() { grep '^RUN_TOKEN=' "$TOKEN_FILE" | cut -d= -f2; }
```

## 1. Golden on a fresh VM `wp-gold`

Both network phases run as `/run/`s. In production each is under 300 s of CPU: about 100 and 250 s
at 90-100 MIPS (51 and 125 s locally at about 200).

```sh
$H golden wp-gold --mem 112 --phase apk        # prints {"step":"golden-apk","ok":true,...}
$H golden wp-gold --mem 112 --phase download   # {"step":"golden-download","ok":true,...}
```

The build phase (install, seed, finish) needs no network. It takes 460 s locally, so expect about 900 s
of CPU in production. Run it as a job:

```sh
curl -sS -X POST "$BASE/job/wp-gold" -H "authorization: Bearer $(tok)" -H 'content-type: application/json' \
  --data "$($H body job-golden --mem 112)"
# -> {"id":"j-...","state":"running"}; poll until state is done with rc 0:
curl -sS "$BASE/job/wp-gold/<id>" -H "authorization: Bearer $(tok)" | jq '{state, rc, hops, checkpoints, outTail: (.outTail|.[-600:])}'
```

- The job's command has no file-install step. A job's script travels in one kwtty OPEN frame of at most
  64 KiB, and the base64 tar of the guest files would not fit (seen locally: "OPEN frame would be
  73922 bytes"). The two `/run/` phases install the files.
- `outTail` ends with the golden.json line: `{"name":"wp-7.1.5-p1000-s1",...,"posts":1000,"comments":2940,...}`.

Export to R2 as `wp-7.1.5-p1000-s1` through whatever export route the deploy has (VM.diskExport RPC;
`POST /ci/golden/wp-7.1.5-p1000-s1 {"vm":"wp-gold"}` on the CI Worker). It is immutable once written.

## 2. Serving VM `wp`

1. Import the golden into `run-wp` (VM.diskImport `wp-7.1.5-p1000-s1`). If the deploy has no import
   route, serve from `wp-gold` itself: its disk is the golden.
2. Write the web hooks and smoke-test the stack in one `/run/` (this must happen while the web kernel
   is not serving, since `/run/` gets 409 then):

   ```sh
   $H web-hooks wp --mem 96 --swap 1024M
   # /data/web/start.sh = "WP_SWAP=1024M /data/wp/bin/wp-serve.sh", /data/web/stop.sh = "/data/wp/bin/wp-stop.sh";
   # then wp-serve.sh in the foreground (7 warm requests, codes 200) and a clean stop.
   ```

   - The boot hook gets 120 s. `wp-serve.sh` starts nginx, php-fpm and MariaDB (MariaDB under
     `setsid`), then returns. The pre-warm goes on in the background (log /run/wp/warm.log).
   - The stack's start was 21-31 s locally, so expect about 60 s in production.

3. Browse: `$BASE/vm/wp/http/?v=<view key>`. The view key is HMAC(RUN_TOKEN, "http:wp") (it answers 303
   and sets a cookie). For a scripted check with the bearer token:

   ```sh
   curl -sS -o /dev/null -w '%{http_code} %{time_total}s\n' "$BASE/vm/wp/http/" -H "authorization: Bearer $(tok)"
   curl -sS "$BASE/vm/wp/http/" -H "authorization: Bearer $(tok)" | grep -o 'href="[^"]*vm/wp/http[^"]*"' | head -3   # links carry the prefix
   ```

   - Boot to the first request is about 1-2 s, plus the hook (about 60 s), plus the OPcache compile on
     the first PHP request if the warm-up has not finished.
   - After that, expect 2-5 s per page (CPU-bound PHP on the interpreter). Theme assets are static
     files served by nginx.
   - The mu-plugin `wp-serve-proxy.php` builds absolute URLs from `X-Forwarded-Host`,
     `X-Forwarded-Proto` and `X-Forwarded-Prefix: /vm/wp/http`. Without them, links point at the site
     root, outside the prefix.
