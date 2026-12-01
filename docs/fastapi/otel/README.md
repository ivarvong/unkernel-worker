# End-to-end traces of the FastAPI guest

One OpenTelemetry trace per request: client → Worker → DO → bridge → guest kernel → uvicorn/FastAPI → Postgres, on
one clock. Measured Tue Dec 1, 2026, America/New_York (EST). Kernel bundle `worker-kernel-0ae94b94`. Prod is the
`unkernel-redis-poc` Worker, version `15a4e152-f9a0-4094-a31e-8ba088a7b93a` (deployed 10:13 AM EST).

| | keep-alive bridge (new) | kwtty CONNECT per request (old) |
|---|---|---|
| local | [health](local/keepalive/health.png) · [get](local/keepalive/get.png) · [post](local/keepalive/post.png) | [health](local/connect/health.png) · [get](local/connect/get.png) · [post](local/connect/post.png) |
| prod | [health](prod/keepalive/health.png) · [get](prod/keepalive/get.png) · [post](prod/keepalive/post.png) | [health](prod/connect/health.png) · [get](prod/connect/get.png) · [post](prod/connect/post.png) |

Each PNG is the median request (client total) of 30 at c=1, with kotel on. Next to it: `<kind>.otlp.json` (that
request as an OTLP/HTTP JSON `ExportTraceServiceRequest`, one resource per lane), `<kind>.raw.json` (all 30 requests:
the client's times and the DO's records) and `summary.json` (every request's hop breakdown, p50 and mean).
`prod-notel/` is the same collector with kotel off, 3 interleaved repeats per arm (the numbers in
[../README.md](../README.md#one-request-hop-by-hop)); no guest kernel lane there.

## How a trace is made

- **Client** (`scripts/otel-collect.mjs`) sends `traceparent: 00-<trace>-<client span>-01`.
- **Worker** (`tracedWeb` in `src/index.ts`, only for requests with a traceparent): one trivial RPC to the DO first
  (`webPing`, the Worker↔DO round trip alone), then the fetch with the Worker's span as parent. Once the body is
  through it reports arrival, response head and end (its `Date.now()`) to the DO (`webTraceWorker`).
- **DO** (`src/otel.ts`): marks on its clock at each step (ensureWeb, connect/reuse, write, written, first byte,
  head, body, end), guest idle intervals (vclock `enterIdle`/`leaveIdle`, by timer or host wake), disk syncs
  (`store.ts` `syncHook`), yields and gated yields. `GET /vm/<id>/web/traces` returns (and drops) the finished ones.
- **Bridge → guest**: the DO sends `traceparent: 00-<trace>-<bridge span>-01` to uvicorn.
- **Guest kernel lane = kotel** (`unkernel/js/core/kotel.ts`, merged in #1): with `KOTEL=1` or per VM with
  `POST /vm/<id>/web/telemetry {"on":true}` (cold boot: kwtel's ring exists only if armed at boot; `{"on":false}`
  restores without it) the web kernel runs kotel with `onTrace`; kotel sees the traceparent in the request bytes
  uvicorn read, joins the trace under the bridge span, and its spans (server span, read_request, write_response, and
  per-process CPU attributes `kotel.cpu.ms.<proc>`) go onto the DO's trace (`kotelSpans` in `src/otel.ts`). This is
  kotel's own span model and OTLP shape, not a second decoder; with `OTEL_EXPORTER_OTLP_ENDPOINT` set it also exports
  them itself. kotel ends a keep-alive request's trace at the next request on the connection or when the pool closes
  it (4 s idle), so the collector waits 5.5 s before reading.
- **uvicorn / python, postgres lanes**: `guest/fastapi/app.py` (pure ASGI middleware, only for requests with a
  traceparent) returns its spans (asgi, handler, each `pg <VERB>`) in `x-uk-spans` (CLOCK_MONOTONIC ns); the DO
  strips the header from the client response. kotel does not parse the Postgres protocol (it does MySQL and FastCGI),
  so the SQL spans come from the app.
- **Render**: `node scripts/otel-render.ts <otlp.json> <png> [title]` with [mpljs](https://github.com/ivarvong/mpl)
  (`MPL=/workspace/mpl`, sha `8befb5c`), Node 24 (type-stripped .ts).

## One clock: the DO's

| lane | source | mapping onto the DO clock | error |
|---|---|---|---|
| DO host, bridge | `guestPeekMs()` = max(vclock.last, `performance.now()`) | itself | local: workerd's timer is 1 ms; prod: see below |
| guest kernel (kotel) | kwtel ns = (`guestPeekMs()` + monoOffset) × 1e6 | ms = ns / 1e6 − monoOffset (exact: same source) | vclock lead, ≤ `leadMs` (local ≤ 3.7 ms, prod ≤ 13.5 ms over a run) |
| uvicorn / python | CLOCK_MONOTONIC = guest raw clock − a per-boot constant D | D bracketed over all 30 requests: max(written − asgi start) ≤ D ≤ min(first byte − asgi response start) | half the bracket: local 1.1–1.7 ms, prod 0.65–0.78 ms |
| Worker | `Date.now()` | NTP style: θ = ((DO arrival − Worker send) + (DO head − Worker head)) / 2 | ≤ half the round trip outside the DO: local p50 ~1–1.5 ms, prod p50 25–47 ms |
| client | `performance.timeOrigin + now()` | the same, onto the Worker, then the DO | ≤ half the round trip outside the Worker: local ~3–4 ms, prod ~50–113 ms |

kotel's own export maps guest ns to Unix ns with `Date.now()` at its first record; here the raw ns are mapped with
monoOffset instead, so the kernel and DO lanes share one source with no offset error.

**Prod caveat**: in production workerd's clock stands still while the DO computes; it moves at I/O. The DO, bridge,
guest kernel and Python lanes are then on the guest clock, which vclock advances by at least 0.05 ms per read while
the host clock is frozen: their order and nesting are right, their widths are not wall time. Only the Worker's
(and client's) clocks give wall time in prod, hence "DO time to response head (Worker clock − ping)". In prod PNGs
the gap between the Worker's "DO stub fetch → response head" and the DO's own spans is that hidden compute plus the
network.

## Public traces

Every public request to `/vm/fastapi/http/` (no credentials) is traced end to end and kept, sanitized, in a ring of
the last 500 in the DO's SQLite (table `pub_traces`, written when no guest HTTP request is in flight or 32 are
waiting, so the write doesn't hold a response). No D1, no KV.

- https://unkernel-redis-poc.ivar.workers.dev/vm/fastapi/traces — the most recent ~20, one row each, click to expand
  (server-rendered HTML + SVG, no script); `?live=1` refreshes every 10 s.
- `/vm/fastapi/traces/<32 hex traceId>` — one trace's waterfall and span table; every public response carries it as
  `x-trace-url`.

Lanes: Worker, DO host (incl. `storage.sync` disk saves), bridge (keep-alive or new kwtty CONNECT), guest kernel
(kotel when armed, else the guest's idle periods), uvicorn / python (`asgi`, `handler`), postgres (`pg <verb>`).
Stored per span: lane, name, start, duration and an allowlist of attributes (status code, method, path without its
query string, SQL text with placeholders, idle wake reason). Never stored: headers, cookies, tokens, client
addresses, query strings, bodies. The pages are GET/HEAD only, `PUBLIC_RL`-limited, `no-store`, with a CSP that
allows nothing external; only VMs in `PUBLIC_HTTP` have them, and the admin trace record
(`/vm/<id>/web/traces`) still needs the bearer. Cost: within ~±1 ms locally (see ../README.md "Tracing cost").
