# phpwasm: how fast WordPress can be when PHP runs as wasm

Local only, M3 Max, 2026-11-29 (phpwasm agent). Nothing was deployed and no Cloudflare resources were used. The design
note for wasm-native processes in unkernel is DESIGN.md in this directory.

## Result: p50 per page type, ms

Every column runs the same seeded request set: bench-client.php's PRNG and mix, seed 1, 20 warm-up and 100 measured,
conc 1. The type counts match the guest's base run exactly (home 22, post 40, category 10, search 9, rest 9,
comment 10). The three local columns were primed first with 100 requests of seed 2, so OPcache is full and V8 has
tiered up.

| page | native PHP 8.5 | php-wasm 8.5 in Node | php-wasm 8.5 in workerd | our guest (base, 96 MiB) | workerd / native | guest / workerd | guest / native |
|---|---|---|---|---|---|---|---|
| home | 48.9 | 103.7 | 112.9 | 2283.7 | 2.31 | 20.2 | 46.7 |
| post | 56.8 | 122.6 | 128.3 | 2279.3 | 2.26 | 17.8 | 40.1 |
| category | 51.0 | 108.6 | 121.5 | 2274.9 | 2.38 | 18.7 | 44.6 |
| search | 59.9 | 131.9 | 136.8 | 2907.1 | 2.28 | 21.3 | 48.5 |
| rest | 29.0 | 65.6 | 69.8 | 1592.4 | 2.41 | 22.8 | 54.9 |
| comment (POST) | 51.0 | 36.3 | 39.3 | 524.2 | 0.77 | 13.3 | 10.3 |
| **all, p50** | **52.0** | **109.8** | **120.1** | **2273.7** | **2.31** | **18.9** | **43.7** |
| all, p95 | 64.3 | 133.2 | 139.3 | 2867.8 | | | |

- **The guest column** is S/wp/runs/perf/base.json: PHP 8.4 with OPcache and no JIT, MariaDB, nginx + php-fpm,
  286M guest instructions per request, 136 MIPS.
- **Native comments are slower than wasm comments** because native SQLite fsyncs to APFS. php-wasm's SQLite writes go
  to NODEFS or MEMFS.
- **Native with OPcache JIT (tracing)**: p50 46.3 ms, 11% faster than without.

## Other points (results/)

| Variant | p50 ms | Note |
|---|---|---|
| php-wasm 8.4, Node, out of the box | 331 | OPcache inactive (see Findings) |
| php-wasm 8.4, Node, OPcache file cache (SAPI renamed) | about 180 | home probe |
| php-wasm 8.4, Node, OPcache SHM, asyncify | 139.5 | warm 20, not primed |
| php-wasm 8.4, Node, OPcache SHM, JSPI | 140.1 | warm 20, not primed |
| php-wasm 8.5, Node, asyncify | 111.5 | warm 20, not primed |
| php-wasm 8.5, Node, JSPI | 110.3 | warm 20, not primed |
| php-wasm 8.5, workerd, first 120 requests on a fresh isolate | 125.7 | p95 302: V8 tier-up |
| php-wasm 8.5, workerd, lean ini (OPcache 32 MB, memory_limit 128M) | 121.9 | linear memory 167 MB instead of 188 MB |

- php-wasm 8.4 is about 25% slower than 8.5 under the same protocol, so the headline compares 8.5 with 8.5. Homebrew
  installed 8.5 natively, and php@8.4 was not installed.
- asyncify and JSPI perform the same here.

## Content and setup

- **Software**: WordPress 7.1.5 and wp-cli 2.12.0, the same tarballs as the guest golden (both sha256 match
  wp-golden.sh's pins), with only twentytwentyfive kept. The same options, permalinks, wp-config defines (fixed salts,
  no cron, no outbound HTTP, no revisions) and the comment-flood mu-plugin.
- **Content**: seeded with the guest's seed.php (1000 posts, seed 1). The counts match the golden: 1002 posts and
  pages, 2940 comments, 6 users, 43 terms. All runtimes use one SQLite file, reset before each point.
- **What differs from the guest**:
  - **The database.** SQLite through the SQLite Database Integration plugin 3.1.3 instead of MariaDB. The plugin
    translates MySQL to SQLite in PHP, so DB work shows up as PHP time here. MariaDB was 8% of the guest's CPU
    (172 of 2094 ms).
  - **The front end.** No nginx or php-fpm: native uses `php -S` (cli-server SAPI), php-wasm uses PHPRequestHandler.
    The client is a Node port of bench-client.php's mix (bin/bench.mjs), one request per connection.
  - **WP_HOME** follows the Host header (a wp-config line), so one install serves every port.
- **Page bodies**: identical across native, Node and workerd (SHA-1 over 7 pages, ports normalized). The one
  difference: php-wasm adds one `<link rel='dns-prefetch'>` line to single-post pages. PHPRequestHandler's
  absoluteUrl differs from the Host header, so WordPress sees a different host.

## Findings

1. **OPcache is off in Playground's request path.**
   - OPcache only starts for the SAPI names it knows, and php-wasm's is "wasm". `opcache_get_status()` returns false
     and the file cache stays empty.
   - `await php.setSapiName('cli-server')` before the first request turns it on: 331 → 139 ms with SHM (8.4). With
     the default `file_cache_only` it is about 180 ms.
2. **workerd costs about 9% more than Node** (120.1 vs 109.8 ms).
3. **Cold start in workerd**:
   - isolate boot 73 ms (WebAssembly.Instance of the bundled module plus Emscripten init about 23 ms, untar of 2230
     files into MEMFS 50 ms);
   - first request 600-850 ms (OPcache compile);
   - p95 settles after about 100 requests (Liftoff → TurboFan).

## What breaks or does not fit in workerd

- **Bundle size**: php_8_5.wasm 21.1 MB, the WordPress tar 34.8 MB and the JS 0.6 MB. That is 56.5 MB raw, under the
  64 MiB limit, but 14.7 MB gzipped.
  - The tar is php, json, html, css (without the non-min twins, except theme style.css), one inlined JS file
    (wp-emoji-loader.min.js) and the DB. WordPress also reads that JS file server-side; without it pages differ.
  - All of WordPress would be 109 MB.
  - If the compressed limit (10 MB on paid plans, from memory, not checked here) applies to the upload, the WP files
    have to come out of the bundle (R2 or DO storage, or the unkernel disk).
- **Memory**: linear memory was 64 MB at boot and 167-188 MB after the warm-up, plus about 35 MB of MEMFS file data
  in the JS heap. That is above the 128 MB isolate limit. Local workerd does not enforce it. The ini needs tuning, the
  files must not be held in memory, and memory.grow never shrinks.
- **Persistence**: MEMFS. Comments and other writes vanish when the isolate is evicted. A second pass on one isolate
  returned 409 duplicate-comment.
- **Missing syscalls**:
  - `proc_open` / `popen` are "Function not implemented". wp-cli's `rewrite structure` failed on it, and I set the
    permalinks with `wp eval` instead.
  - No real sockets: Playground's network goes through a proxy, and outbound is off in this bench.
  - No `dlopen` of arbitrary extensions.
  - No fork.
- **Concurrency**: one PHP instance, requests serialized.
- **Runtime code generation**: none needed. The .wasm is imported as a CompiledWasm module and only instantiated.

## Files

- `bin/`: copies of the scripts from S/phpwasm/bin:
  - `cli.mjs`: php-wasm CLI with the site mounted;
  - `serve-node.mjs`: php-wasm behind node:http;
  - `bench.mjs`: the request mix;
  - `point.sh`: prime, then measure;
  - `pack.py`: the WP tar;
  - `cmp.sh`: compares page bodies.
- `worker/`: the throwaway Worker (`cloudflare.config.ts`, src/index.js, src/shim.js). It ran under `cf dev` on
  127.0.0.1:8420 only.
- `results/`: one JSON per run (`final-*` are the primed points above).
- The working tree (node_modules, site, golden DB, logs) is in S/phpwasm, about 0.9 GB.
