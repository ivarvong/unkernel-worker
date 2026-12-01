# kotel: live OpenTelemetry traces of unmodified guest servers, forced from the kernel

Local only (cf dev plus a Jaeger in Docker); nothing was deployed or committed. kotel agent, 2026-11-29.

Every HTTP request a guest server answers becomes a trace. The span tree comes from kernel events only:
- the request (method, route, status, sizes, client from X-Forwarded-For, the caller's traceparent);
- the FastCGI handoff and the PHP execution behind it (on-CPU time and samples);
- every SQL command, with normalized text, rows and duration;
- file I/O over a threshold, with the path;
- outbound connects and HTTP calls;
- swap-in waits, and slow system calls.

Nothing in WordPress, nginx, PHP, MariaDB, busybox or node was changed, configured or preloaded. The spans are built live in the host as the kernel's ring drains, and exported as OTLP/HTTP JSON in batches.

## Results (local cf dev, M-series, interpreter only; 2026-11-29)

**WordPress proof.**
- Setup:
  - the wp agent's bench, run unchanged: golden `wp-7.1.5-p1000-s1`;
  - 96 MiB guest, 1 GiB swap + zswap, n=100 measured after 20 warm-up requests, conc 1, 100k sample period;
  - three kotel runs.
- Each run produced 120 traces for 120 bench requests: exactly one per request.
- `proof-ot96*.json` (tools/proof.ts) has the details.

| | ot96a | ot96b | ot96c |
|---|---|---|---|
| traces / bench requests | 120 / 120 | 120 / 120 | 120 / 120 |
| tree coverage of wall time, measured 100: min / p5 / median | 99.71% / 99.83% / 99.90% | 99.50% / 99.90% / 100% | 99.85% / 99.91% / 100% |
| requests under 95% coverage | 0 | 0 | 0 |
| SQL spans (with text) in the 100 / per request (min) | 3297 / 33.0 (20) | 3297 / 33.0 (20) | 3297 / 33.0 (20) |
| SELECT spans / MariaDB `Com_select` (bench's own counter) | 2977 / 2977 | 2977 / 2977 | 2977 / 2977 |
| INSERT spans / `Com_insert` | 10 / 10 | 10 / 10 | 10 / 10 |
| mean latency: bench client / root spans (ms) | 2309.3 / 2308.8 | 2469.0 / 2468.9 | 2211.1 / 2210.9 |
| status codes: bench / spans | 90×200, 10×302 / same | same / same | same / same |
| spans per request (mean) | 45 | 43 | 41 |
| ring drops | 0 | 0 | 0 |

- **Every SQL command has a span.** Over a whole run, the kernel's raw DATA records show php-fpm writing 3,922 COM_QUERY and 120 COM_INIT_DB packets. That is 4,042, and kotel made 4,042 command spans.
- **One counter does not match one-to-one: MariaDB's `Questions`.** Over the measured 100 requests it counted 3,498, against 3,397 commands. The difference is 101: 1 per request plus 1. That is likely COM_QUIT plus the bench's own status query; this was not verified.
- **Coverage** is the union of the root's direct children over the root's interval: read request, FastCGI (which contains PHP, which contains the SQL), and write response.
- Example: `example-post-median.txt` is the median post page (2.45 s, 43 SQL commands). Per span it shows:
  - php-fpm's on-CPU time, 2,260 ms of the 2,446 ms;
  - each query's normalized text, rows and the server's CPU;
  - the swap-in waits and file reads with paths.
- `first-trace.txt` is the cold first request (11.8 s, 328 spans). It shows OPcache compiling: file reads of `wp-includes/*.php` with paths, swap-ins, and MariaDB opening `table_stats.frm`.

**Generic HTTP servers** (`tools/generic-guest.sh`; `generic.rows.json`; `generic-node-busybox-jaeger.png`).
- Setup:
  - busybox httpd (busybox-extras; forks per connection, the child writes to a dup'ed fd);
  - a node:http server (one event loop), on a fresh Alpine VM.
- 11 requests made 11 traces with the right status: 200, 404 and 503. The 503 is kept as an error when the head ratio is 0.
- The caller's `traceparent` was used:
  - for the busybox requests, the trace id is `4bf92f35…`;
  - for node `/proxy`, the trace id is `0af76519…`.
- **Joined traces.** node's `/proxy` makes an outbound HTTP call to busybox. That gives one trace:
  - `GET /proxy` [node] → `connect 127.0.0.1:8080` → `GET` (client) → `GET /index.html` [httpd] with its read and write spans;
  - this falls out of the loopback port match; nothing propagates headers.
- `client.address` comes from X-Forwarded-For (203.0.113.7).
- **Coverage is low for node** (4–48%). The handler's own JavaScript time and timers are not child spans. They show up as the root's `kotel.cpu.ms`: for example, 134 ms of a 215 ms `GET /`. See Limits.

**The inbound path.** `/vm/ot-web/http/` reached WordPress started by `/data/web/start.sh` (wp-serve.sh), in the web kernel with `KOTEL=1`. Five browser-style requests carried a random `traceparent` and `cf-connecting-ip: 198.51.100.N`. At the receiver, each had:
- the caller's trace id;
- a root whose `parentSpanId` is the caller's span id;
- `client.address` = 198.51.100.N;
- 20–21 SQL spans;
- the services nginx, php-fpm and mariadb.

**Export validation.**
- Jaeger 1.65 (its OTLP receiver is the OTel collector's) ingested everything kotel sent while it was up: 891 spans from the first run, then ot96a, ot96b, generic. The screenshots are from it.
- Docker went down during ot96c. From then on I used `tools/otlp-recv.mjs`, a small OTLP/HTTP JSON receiver. It checks each request against the OTLP proto3 JSON mapping (trace/v1, common/v1, resource/v1):
  - known fields only;
  - ids as lowercase hex of the right length, not all zero;
  - uint64/int64 as decimal strings;
  - enums in range;
  - end ≥ start;
  - one value per AnyValue;
  - no duplicate attribute keys;
  - a service.name.
- It accepted all 17 kotel requests (7,534 spans: the ot96a and generic logs replayed through kotel, and the live inbound test) and rejected the one deliberately bad payload with every error listed.
- The configured header (`OTEL_EXPORTER_OTLP_HEADERS=x-kotel-test=local`) arrived on all 8 export requests the worker made live. The offline replays send none.

**Overhead against kprof-only.**
- Same kernel, same period (100k). The only difference is the kotel option (`data_cap` 1024, `path_ns` 1 ms, the live assembler and the export).
- Runs were interleaved in the order kp, ot, ot, kp, kp, ot.

| run | mode | req/s | mean ms | p95 ms | log bytes (stored /run/ log) |
|---|---|---|---|---|---|
| kp96a | kprof-only | 0.362 | 2762.7 | 5901.3 | 58.0 MB |
| ot96a | kotel | 0.433 | 2309.3 | 3138.8 | 73.7 MB |
| ot96b | kotel | 0.405 | 2469.0 | 5365.6 | 68.4 MB |
| kp96b | kprof-only | 0.449 | 2224.8 | 3083.5 | 49.6 MB |
| kp96c | kprof-only | 0.475 | 2103.1 | 2904.7 | 52.6 MB |
| ot96c | kotel | 0.452 | 2211.1 | 3086.8 | 69.3 MB |
| **mean** | kprof-only / kotel | **0.429 / 0.430** | **2363.5 / 2329.8** | | 53.4 / 70.5 MB |

- **No difference is measurable at this noise.**
  - The host was shared with other agents' work; a headless Chrome was using about 8 cores.
  - Runs of the same mode differ by up to ±13%, and the means differ by +0.3% req/s.
- **The direct costs, measured on their own, bound the overhead well below that noise:**
  - **Host assembler:**
    - 0.16 µs per record over the stored log: 1.06M records, 171 ms for 120 requests.
    - 0.072 µs for each clock-call SYS record, which the log leaves out but the live feed sees: about 20M per run.
    - About 1.6 s of the kernel thread's time per 300 s run, about 0.5%.
  - **Kernel:** about 250 DATA records per request (29.7k over 120 requests), each a kmalloc and a copy of at most 1 KiB, plus a PATH record per slow file call. The ring's peak fill went from 58–76 KiB to 68–87 KiB of 1 MiB, with 0 drops.
  - **Stored log:** +32%, about 140 KiB per request. The live web kernel keeps no log (`keepLog: false`).
- **One failure found and fixed.** When Docker died mid-run (ot96c), an export `fetch` to the dead endpoint hung with no timeout, and that run exported 3,545 of 5,770 spans. Export now has a 10 s `AbortSignal.timeout` per attempt. It has not been re-run against a dead endpoint since.

**Sampling** (tools/replay.ts on ot96a's log, 120 requests; on generic3's log):
- With `KOTEL_SAMPLE=0.1` and slow ≥ 3 s, 13 were head-sampled (10.8%), 13 more were kept as slow and 94 were dropped.
- With ratio 0.25, 26 were kept (21.7%).
- With ratio 0 and slow ≥ 2.5 s, 53 were kept as slow.
- On generic3 with ratio 0, the 5 requests that carried a sampled traceparent were kept (parent-based), and the 503 was kept as an error.

## What is in this drop

| File | What |
|---|---|
| `0060-wasm-kwtel-payload-heads-of-socket-I-O-and-paths-of-.patch` | The kernel change, on top of 0057 and 0059 (kprof). It goes into `kernel/patches/linux/`. kwtel becomes version 2 (see below). |
| `unkernel.wasm` (+ `.sha256`) | The bundle: the 0057 + 0059 + 0060 kernel, with kwemu from the shared src/ (kprof v3, unchanged by kotel) and the release's initrd, cmdline and data disk. Install it as `cf-worker/src/unkernel.wasm`. |
| `kotel.diff` | Host side against the shared tree (`patch -p1`): new `js/core/kotel.ts` and `cf-worker/src/kotel.ts`; small hooks in `js/core/telemetry.ts`, `js/core/kernel.ts` and `cf-worker/src/index.ts`. |
| `first-trace.txt`, `first-trace-jaeger.png` | The first live trace (WordPress, cold OPcache request) as text, and a warm request in Jaeger. |
| `example-post-median.txt` | The median post page of the 100 measured requests, as a span tree. |
| `generic-node-busybox-jaeger.png`, `generic.rows.json` | Plain HTTP servers (busybox httpd and node:http): one trace per request, traceparent honoured, node → busybox call joined into one trace. |
| `proof-ot96*.json` | The WordPress proof per kotel run (tools/proof.ts). |
| `runs.json` | The bench lines of every overhead run (kprof-only and kotel). |
| `tools/` | `wprun.sh` (bench driver), `proof.ts`, `replay.ts` (feeds a stored `.kwtel.gz` through kotel offline, the same code as live), `unit.ts` (parser checks and a test export), `generic-guest.sh`, `kbuild.sh` / `kexport.sh` (Docker kernel build and patch export), `dev.sh`. |

## Configuration

kotel is off unless `KOTEL=1`. With it, the web kernel (`/vm/<id>/http/`) boots with telemetry armed and kotel on. The sample period is `KPROF_PERIOD`, or 100000 if that is unset. A local `/run/` gets kotel with `"telemetry": {"period": N, "key": K, "otel": true}`; like kprof's /run/ telemetry, that needs `KPROF_LOCAL=1`.

| Variable | Default | What |
|---|---|---|
| `KOTEL` | off | `1` turns kotel on |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | OTLP/HTTP base URL; `/v1/traces` is appended. Unset: spans are built and counted but not sent. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none | the full traces URL (takes precedence) |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | a secret: `k=v,k2=v2` with URL-encoded values, e.g. `authorization=Bearer%20xyz` |
| `OTEL_RESOURCE_ATTRIBUTES` | none | `k=v,…` added to every resource |
| `KOTEL_SAMPLE` | 1 | head sampling ratio |
| `KOTEL_SLOW_MS` | 1000 | requests at least this slow are always kept |
| `KOTEL_SYSCALL_MS` | 10 | system calls at least this slow become spans |
| `KOTEL_FILE_MS` | 1 | file calls at least this slow become spans with their path (this is the kernel's `path_ns`) |
| `KOTEL_DATA_CAP` | 1024 | bytes of each socket read and write the kernel copies (max 4096; the kernel's `data_cap`) |

In code: `createKernel({ telemetry: { period, otel: KotelOptions } })`. `KotelOptions` also takes the caps listed under Limits, an `onTrace` callback and a custom `post`.

Locally, I ran Jaeger all-in-one 1.65.0 in Docker (OTLP/HTTP on 127.0.0.1:24318, UI on :26686) and pointed the dev worker's `OTEL_EXPORTER_OTLP_ENDPOINT` at it. The header path was exercised with `OTEL_EXPORTER_OTLP_HEADERS=x-kotel-test=local` from `.dev.vars`.

## How it works

**Kernel (0060, kwtel v2).** `struct kw_tel` gains two host fields, which are written before boot like the period. Neither is visible to the guest.
- `data_cap`: after the SOCK record of a socket read or write that moved bytes, a DATA record (type 14) holds its first `min(ret, data_cap)` bytes:
  - the buffer of read, write, recvfrom and sendto;
  - the first 8 iovecs, in order, of readv, writev, recvmsg and sendmsg.
  - The copy is made in task context before the record is reserved (kmalloc + copy_from_user), so it may fault.
- `path_ns`: after the SYS record of a file call that took at least this long, a PATH record (type 15) holds the file:
  - `d_path` of the fd for read, write, pread, pwrite, readv, writev, fsync, fdatasync, getdents64, fstat, ftruncate, fallocate, flock, fcntl and sendfile;
  - the path argument for openat, newfstatat and statx.
- Both fields at 0 behave exactly as version 1. The host accepts version 1 or 2, and enables kotel only on 2.

**Host.** `Telemetry.drain()` (telemetry.ts) feeds every record to `Kotel.feed()` (kotel.ts) as well as to kprof's decoder. Each drain ends with `tick()`, which finishes requests and flushes the export. `wasm_tel_clock` also drains when the ring is over half full (checked every 64 records), because DATA records are large. At 0 ring drops in every run here, this held.

**Attribution model** (`js/core/kotel.ts`):
- **Sockets** are keyed by `struct sock`. Each records:
  - who accepted or connected it;
  - which processes hold it: fork copies holders; close and exit remove them, and a socket ends 20 ms after its last holder lets go with no further use, so dup'ed fds survive;
  - its in-guest peer: AF_UNIX by peer sock, loopback TCP by port pair;
  - the protocol its first bytes show: an HTTP request line, FastCGI `01 01`, the MySQL/MariaDB greeting `0a`.
- **Threads** are bound to "the span they work for":
  - a server thread to the request it read last;
  - a thread reading a socket whose other end is bound, to that end's span: php-fpm to nginx's FastCGI span, mariadbd's connection thread to the SQL span php has open on it.
  - Everything a bound thread does goes to its span:
    - on-CPU time, from switch records (exact);
    - samples;
    - major faults, as swap-in waits (merged when under 2 ms apart, with zswap loads and disk swap-ins from the fault's VM delta);
    - file calls over `KOTEL_FILE_MS`, with their PATH;
    - other system calls over `KOTEL_SYSCALL_MS`, except event-loop and accept waits;
    - connects.
- **A request** starts when an accepted socket delivers a complete HTTP request head.
  - If the socket's peer is a bound guest client (node → busybox, say), the request joins the client's trace under its client span. Otherwise it takes the caller's `traceparent` (trace id, parent span id, sampled flag) or a new random trace id.
  - It ends at the socket's close, or at the next request on a keep-alive connection, and is finished 50–250 ms of guest time later, so its children can close.
- **Sampling** is decided when the request finishes, with the whole tree in hand:
  - kept if head-sampled: the caller's sampled flag (parent-based), else the trace id's low 52 bits below `KOTEL_SAMPLE` (as TraceIdRatioBased);
  - always kept for a 5xx status or an error span, or at least `KOTEL_SLOW_MS`;
  - otherwise counted and dropped.
- **Export:**
  - a resource per guest process: `service.name` is the process (nginx, php-fpm, mariadb, httpd, node-MainThread), with `process.pid`, `process.executable.*`, and `service.namespace`/`host.name` set to the VM;
  - batches of up to 1000 spans, or every 2 s;
  - one POST in flight; a failure is retried once and then dropped and counted.

## Span model

| Span | Kind | Process | Attributes |
|---|---|---|---|
| `{method} {route}` (root) | SERVER | the server (nginx, httpd, node) | `http.request.method`, `url.path`, `url.query`, `url.scheme` (from X-Forwarded-Proto), `http.route` (derived, see below), `server.address`/`server.port` (Host), `client.address` (first X-Forwarded-For entry, else the peer), `network.peer.*`, `network.transport`, `network.protocol.version`, `user_agent.original`, `http.request.body.size`, `http.response.status_code`, `http.response.body.size`, `error.type` (5xx). Also `kotel.cpu.ms.<process>` per process, `kotel.db.queries`, `kotel.tree.coverage`. |
| `http.server.read_request` | INTERNAL | server | accept (or keep-alive read) to the end of the read that completed the head |
| `http.server.write_response` | INTERNAL | server | first to last response write |
| `fastcgi` | CLIENT | nginx | `rpc.system=fastcgi`, `network.transport=unix`; from connect to close |
| `php-fpm84 fastcgi` (the PHP execution) | SERVER | php-fpm | `code.filepath` (SCRIPT_FILENAME from FCGI_PARAMS), `kotel.fcgi.request_uri`, `kotel.cpu.ms` (on-CPU time from switch records), `kotel.cpu.samples` (kwemu samples, 1 per period of user instructions), `process.pid`, `thread.id` |
| `mariadb connect` and `mariadbd unix serve` | CLIENT / SERVER | php / mariadbd | handshake: `db.system.name`, `db.user`, `db.namespace` |
| `{op} {table}` (each SQL command) | CLIENT | php-fpm | `db.system.name` (`mariadb` from the greeting's version), `db.query.text` (normalized), `db.operation.name`, `db.collection.name`, `db.namespace`, `db.response.returned_rows` (when the whole result set is in the captured bytes), `db.response.affected_rows` (OK packet), `db.response.status_code` and `error.type` and status ERROR (ERR packet), `kotel.db.response.bytes`, `kotel.db.query.truncated`. `kotel.cpu.ms` here is the **server's** CPU (mariadbd's connection thread while it works on this command). Children: the server's swap-in waits and file I/O. |
| `connect {addr}:{port}` / `connect unix` | CLIENT | caller | `server.address`, `server.port`, `network.*`; renamed to `fastcgi` or `{db} connect` once the protocol shows |
| `{method}` (outbound HTTP) | CLIENT | caller | `url.full`, `server.address`, `http.response.status_code` |
| `file read\|write\|open\|stat {basename}`, `fsync` | INTERNAL | caller | `file.path`, `kotel.syscall`, `kotel.io.bytes`, `kotel.fd` |
| `swap-in wait` | INTERNAL | caller | `kotel.faults`, `kotel.wait.ms`, `kotel.zswap.loads`, `kotel.swap.disk_reads` |
| `syscall {name}` | INTERNAL | caller | `kotel.syscall`, `kotel.syscall.nr`, `kotel.syscall.errno` |

**SQL normalization:**
- Quoted strings, numbers, hex literals and negative numbers become `?`.
- `IN (?, ?, …)` becomes `IN (?)`, and multi-row `VALUES` collapses to one row.
- Comments are dropped and whitespace is collapsed; backquoted names are kept.
- COM_QUERY, COM_INIT_DB (`USE`), COM_PING, COM_STMT_PREPARE and COM_STMT_EXECUTE are recognized; anything else is named `COM_0x..`.
- Query text beyond the captured bytes is cut and flagged.

**`http.route` is derived, not the framework's route.** It is the path, with numeric, long-hex and UUID segments replaced by `{id}`. A WordPress permalink therefore still carries its slug. The attribute `kotel.route.derived=true` says so.

## Limits

- **Bounded memory per VM.** Each cap is counted in the stats when it turns something away (`droppedRequests`, `droppedSpans`, `droppedQueueSpans`):
  - 256 requests in assembly;
  - 2000 spans per trace;
  - 8192 sockets (least recently used first);
  - 20000 spans waiting for export (oldest first).
  - Per thread: one binding, one open swap span and one pending file span.
- **What only the captured bytes show.**
  - A header beyond `KOTEL_DATA_CAP` of the request head (1 KiB) is missed. That includes a late `traceparent`; raise the cap if callers send big heads. The head may span several reads; up to 16 KiB is accumulated.
  - Long SQL text is cut at the cap and flagged.
  - Row counts exist only for result sets that fit in the first read's captured bytes.
- **Protocols.**
  - HTTP/1.x server and client, FastCGI, and MySQL/MariaDB (text protocol, plus prepare/execute by statement id).
  - TLS inside the guest is opaque: the spans become plain connects, with no method, status or SQL.
  - HTTP/2 and gRPC are not parsed.
  - Unknown protocols still get connect and serve spans, and their thread propagation.
- **Attribution is heuristic for event loops.** A single-threaded server (nginx, node) is bound to the request it last read, so CPU between two interleaved requests goes to the later one.
  - With conc 1, as the WordPress bench runs, it is exact.
  - mariadbd's background threads (InnoDB I/O, purge) are not attributed. Their effect shows up as the SQL span's wait.
- **Coverage** means the share of the root's wall time that its direct children (read, FastCGI, write, connects, …) cover.
  - For a plain server that computes the answer itself (node), the rest is the server's own CPU, which is reported as `kotel.cpu.ms` on the root rather than as a span, and timers. For example, `/slow` waits 120 ms in setTimeout and is 4% covered.
  - The 95% figure is for WordPress, where PHP runs behind FastCGI.
- **Clocks.** Span times are guest monotonic time, plus an offset measured once (Unix time minus the record clock) at the first record. Guest time can run ahead of the host when a guest spins on the clock (vclock), which skews absolute timestamps, not durations.
- **UP kernel only**, like kprof: one ring.
- **Export.**
  - OTLP/HTTP JSON only (no protobuf, no gzip).
  - No persistent retry: a failed batch is retried once, then dropped and counted.
  - Export runs on the kernel's isolate via `fetch()`.
- **Not done.**
  - Response-side HTTP/1.1 chunked parsing (body size is bytes written minus the head).
  - `server.address` for AF_UNIX peers (the socket path is not in SOCK records).
  - PHP function names in spans (the samples have the native stacks, as in kprof).

## Reproduce

- **Kernel:**
  - `tools/kbuild.sh` in the kwbuild container (`-v kwb:/w -v <tree>:/host:ro`);
  - then `node kernel/tools/bundle.mjs vmlinux32.wasm <release initrd> -o unkernel.wasm --cmdline "console=hvc0 rdinit=/init" --datadisk <release datadisk> --no-gzip`;
  - `tools/kexport.sh` re-exports 0060.
- **Dev:** `tools/dev.sh` runs cf dev on port 8975 as worker unkernel-ot, with its own registry and state. The dev-local config sets `KOTEL=1`, `KPROF_LOCAL=1` and `OTEL_EXPORTER_OTLP_ENDPOINT`; `.dev.vars` sets `OTEL_EXPORTER_OTLP_HEADERS`.
- **Collector:** either Jaeger, `docker run -d --name ot-jaeger -e COLLECTOR_OTLP_ENABLED=true -p 127.0.0.1:24318:4318 -p 127.0.0.1:26686:16686 jaegertracing/all-in-one:1.65.0`, or the validating receiver, `node tools/otlp-recv.mjs 24319 out.jsonl`.
- **Bench:** `tools/wprun.sh <label> 96 100000 <0|1> --n 100 --warm 20`, then `node tools/proof.ts <runs dir> <label>`.
- **Generic servers:** `tools/generic-guest.sh`, shipped to a VM's `/run/` as one command with telemetry `{"otel": true}`.
- **Inbound path:** `tools/webtest.sh`. Note: the golden's /data/wp/bin has no wp-serve.sh. Ship the bench's file bundle first: the first command of `wp-run.sh body bench`.
- **Offline:** `node tools/replay.ts <label>.kwtel.gz [endpoint] [--ratio R] [--slow-ms M] [--text N]` feeds a stored log through the same assembler as the live path.

