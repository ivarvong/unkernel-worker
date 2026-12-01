# Design note: inbound HTTP to a guest port (`/vm/<id>/http/*`)

Status: note only, not implemented (2026-11-29, wp agent). It is about 80-120 lines once the
lifecycle and the busy guard are written properly, so it did not meet the "under 100 clean lines" bar.

## What exists already

- The SDK has HTTP into the guest: `KernelInstance.fetch(input, init)` (js/core/instance.ts) is
  `fetchOver()` (js/core/http.ts) over `vm.connect(port)`, a vsock byte stream that kwtty splices
  onto a TCP connection to the guest's `127.0.0.1:<port>`. One request per connection, no
  keep-alive, bodies stream both ways, 64 KiB header cap. The URL's port picks the guest port
  (default 80), its host only becomes the Host header.
- So no change to net.ts or the guest network stack is needed: this does not go through the
  guest NIC or `connect()` at all.

## Shape

1. Route, in the Worker's fetch (index.ts): `/vm/<id>/http/<path>?<query>` with the VM_TOKEN.
   The token comes as `?t=` once; the Worker answers with a redirect that sets a `HttpOnly;
   Secure; SameSite=Strict; Path=/vm/<id>/http/` cookie holding an HMAC of (`<id>`, expiry)
   under VM_TOKEN, and strips `t` from the URL (a token in every asset URL ends up in logs and
   Referer headers; the sec review flagged the same for `/ci/`). Everything else under the
   prefix needs the cookie: 401 without it.
2. Object: the same `run-<id>` object as `/run/<id>`, so the WordPress disk is the one the golden
   and the bench use. A new `#web: Promise<KernelInstance> | undefined` holds a long-lived kernel
   booted on the data disk (as `#selftest` boots it: alpine erofs, `#dataDisk({ journal: false })`,
   net on, 96 MiB plus the swapfile), and runs `sudo /data/wp/bin/wp-start.sh` once after boot.
3. Forward: `vm.fetch("http://localhost" + path + query, { method, headers, body: req.body,
   redirect: "manual" })`. Rewrite `Location` and `Set-Cookie` paths that start with `/` to the
   `/vm/<id>/http/` prefix. WordPress builds absolute links from `home`/`siteurl`, so the web
   kernel sets them per boot: `WP_HOME` and `WP_SITEURL` in wp-config.php from an
   `X-Forwarded-Prefix`-style header that a mu-plugin reads, or `wp option update home` to
   `https://<worker host>/vm/<id>/http`. The mu-plugin is cleaner: it leaves the golden disk's
   options untouched, so the bench's pages stay byte-identical.
4. Lifecycle: an idle alarm stops the web kernel after 5 minutes without a request (the terminal
   VM's alarm already does this), with `wp-stop.sh` first so MariaDB shuts down cleanly, then
   `vm.sync()` and `vm.dispose()`.
5. Busy guard: `/run/`, `/job/` and `diskImport` must refuse (409) while `#web` is up, and the web
   route must refuse while `#running` or a job runs: two kernels must never mount one disk.

## Costs and limits

- Every page is 0.4-3 s of interpreter CPU (see the bench results), and the 300 s CPU limit applies
  per invocation. Each HTTP request is its own invocation, so long-lived serving fits; a page load
  with 20 assets is about 20 invocations.
- Static assets (theme CSS/JS, about 1 MB for twentytwentyfive) are served by nginx from the
  guest. A cheaper variant serves `wp-includes/` and `wp-content/themes/` from Workers static
  assets, copied out of the golden at build time, and only forwards PHP.
- Writes from the browser (comments, wp-admin) land on the bench's disk. Use a separate VM id
  (`wp-web-*`) imported from the golden for browsing, never a bench VM.
