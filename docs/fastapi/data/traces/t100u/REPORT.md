# t100u: prod traces, fewer round trips, R2, hugepages, Workers Cache

Tuesday, December 1, 2026, America/New_York (ET). Public FastAPI on `unkernel-redis-poc` only. Data, not opinion. No secrets in this file.

Collection: 97 public requests, 83 unique traces from the public ring (`/vm/fastapi/traces`, 20 already present) plus fresh traffic (cold restore from snapshot, after-idle, warm GET/health/POST, POSTs that hit `storage.sync`, `/docs` and `/openapi.json`, `limit=100`, collapsed vs uncollapsed). Entry colos from `cf-ray`: EWR, IAD, DFW, ATL (20 pre-existing ring traces had no colo). Raw records: `requests.jsonl`, `traces.jsonl`, `pages/`, `ab.json`.

Worker→DO is `DO stub fetch → response head` minus `DO webFetch`. Percentiles are linear interpolation. DO / bridge / guest widths are DO-clock; Worker widths are wall time. `fastapi-enam` is still running as a diverging IAD copy and is not the public default.

## Stage table (ms, p50/p90)

| class | n | CONNECT | pg | sync | Worker | Worker→DO | DO host | ensureWeb | CONNECT | write | wait | asgi | pg | storage.sync |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cold-restore (same-isolate stop+GET) | 1 | 1/1 | 0/1 | 0/1 | 1217 | 807 | 410 | 62.4 | 4.05 | 0.95 | 1.55 | 0.85 | — | — |
| evicted-restore (isolate cold; first “warm-health”) | 1 | 1/1 | 0/1 | 0/1 | 911 | 464 | 447 | 176 | 3.65 | 0.95 | 1.65 | 0.90 | — | — |
| after-idle (≥5 s, new CONNECT) | 6 | 6/6 | 3/6 | 0/6 | 76.0/156 | 67.8/148 | 7.91/9.14 | — | 4.35/4.86 | 0.95/1.18 | 2.52/3.22 | 1.96/2.66 | 1.40/1.40 | — |
| warm-health | 8 | 0/8 | 0/8 | 0/8 | 44.5/50.4 | 36.5/41.3 | 9.05/11.9 | — | — | 1.10/1.15 | 1.90/2.29 | 0.97/1.43 | — | — |
| warm-get (`/items/1`) | 9 | 0/9 | 9/9 | 1/9 | 43.0/56.0 | 26.5/51.1 | 4.75/8.97 | — | — | 1.10/1.15 | 3.05/3.82 | 1.98/2.92 | 1.05/1.87 | 17.0 |
| warm-post | 6 | 0/6 | 6/6 | 1/6 | 52.0/78.0 | 45.1/58.3 | 4.55/22.1 | — | — | 1.05/1.12 | 3.10/8.50 | 2.38/7.67 | 1.07/6.50 | 33.0 |
| docs | 4 | 0/4 | 0/4 | 0/4 | 29.0/32.8 | 25.0/27.0 | 4.50/6.40 | — | — | 1.12/1.15 | 1.80/1.80 | 1.02/1.08 | — | — |
| openapi | 4 | 1/4 | 0/4 | 0/4 | 38.5/50.8 | 33.1/46.1 | 5.00/6.53 | — | 4.30 | 1.08/1.14 | 2.45/2.81 | 1.05/1.77 | — | — |
| list-100 | 4 | 1/4 | 4/4 | 1/4 | 80.5/145 | 68.9/125 | 11.8/19.9 | — | 4.20 | 1.00/1.05 | 5.51/9.26 | 4.76/8.65 | 2.38/6.05 | 20.0 |
| collapse | 10 | 0/10 | 0/10 | 1/10 | 44.0/71.1 | 32.6/58.8 | 10.5/15.5 | — | — | 0.98/1.10 | 1.80/2.97 | 0.98/1.54 | — | 14.0 |
| uncollapsed | 8 | 0/8 | 0/8 | 0/8 | 25.0/51.8 | 20.3/46.2 | 3.98/6.00 | — | — | 1.12/1.15 | 1.95/2.57 | 1.10/1.26 | — | — |
| existing (ring at start) | 20 | 0/20 | 20/20 | 2/20 | 56.5/102 | 48.2/95.4 | 6.00/21.1 | — | — | 1.08/1.15 | 2.92/5.12 | 2.10/2.94 | 1.00/1.46 | 13.0/13.0 |
| post-restore GET | 1 | 0/1 | 1/1 | 1/1 | 71.0 | 51.0 | 20.0 | — | — | 1.05 | 4.05 | 3.20 | 1.75 | 19.0 |
| post-restore POST | 1 | 0/1 | 1/1 | 1/1 | 68.0 | 48.9 | 19.1 | — | — | 1.05 | 4.25 | 2.80 | 1.95 | 17.0 |

The evicted-restore (`3f2ec01f…`) was the first collection request: `ensureWeb` 176 ms, then a later same-isolate stop+restore overwrote `webStats` boot counters (imageMs/restoreMs 0–1, memory hit). The intentional cold-restore (DFW) is a second, in-isolate snapshot resume: Worker 1217, W→DO 807, DO 410, `ensureWeb` 62.4. One after-idle client time of ~50 s had Worker total 102 ms (`9cb5df76…`) — not a DO hang.

## Round trips per request

| hop | public path, warm | after idle (before this change) | notes |
|---|---|---|---|
| Worker ↔ DO | 1 `stub.fetch` | 1 | `webPing` already off on the public path (0/83 traces). `webTraceWorker` is a `waitUntil` RPC after the body, not client-visible; kept, and colo is now forwarded as `x-uk-colo`. |
| DO ↔ guest | 1 HTTP, 0 CONNECT | 1 HTTP + 1 kwtty CONNECT | Pool idle 4 s, uvicorn keep-alive 5 s. After ~5 s every request opened a new session (6/6 after-idle traces). |
| guest ↔ pg | 0 health/docs/openapi; 1 GET or POST; 1 list | same | One statement per those handlers. |
| storage writes | 0 or 1 `storage.sync` | same | Threshold / WAL flush, not every POST (1/6 warm-post, 2/7 if counting the post-restore POST, plus occasional GETs). |
| `caches.default` | 0 | 0 | Not on the path. Workers Caching in front of `PublicFastApi` is a different mechanism. |

## Verdicts

### Fewer round trips — keep the bridge warm (shipped)

`webPing` was already off on the public path. The trace-report RPC is after the response; do not drop it without a replacement for Worker head/end/colo. Cache API calls are not on the request path.

The clear leftover RT was the after-idle kwtty CONNECT: p50 4.35 ms, p90 4.86 ms, 6/6 after-idle traces. A 3 s in-DO `GET /health` on the keep-alive pool (does **not** bump the 5-minute VM idle clock) plus an eager open at the end of restore keeps uvicorn (5 s) and the pool (4 s) from dropping the socket. Toggle: `POST /vm/fastapi/web/bridge-keep`. Worker-clock after-idle A/B: `POST /vm/fastapi/web/bench` with `{idleMs:5200,n:6}`.

**A/B, production, Worker clock, 3 repeats, n=6, idleMs=5200, DO always IAD:**

Every `off` run opened 6 connections (plus 1 reuse of the warmup) and closed 6–7 idle. Every `on` run opened 0, reused 13 (warmup + 6 timed + heartbeats), closedIdle 0. The reconnect is gone.

Matched entry colo **DFW** (the only colo with both arms for the same kind in more than one repeat):

| kind | arm | rep | p50 ms | p90 ms | opened | reused | workerColo |
|---|---|---:|---:|---:|---:|---:|---|
| health | off | 2, 3 | 52, 50 | 75, 55 | 6, 6 | 1, 1 | DFW |
| health | on | 1, 3 | 54, 53 | 136, 67 | 0, 0 | 13, 13 | DFW |
| get | off | 1, 3 | 51, 51 | 77, 67 | 6, 6 | 1, 1 | DFW |
| get | on | 1, 3 | 56, 50 | 64, 62 | 0, 0 | 13, 13 | DFW |

Worker-clock p50 in matching DFW is flat (~51–53 ms). That is not a contradiction: from DFW the Worker→DO RPC is ~45–50 ms and dominates the 4.4 ms CONNECT. One `on` health p90 of 136 ms (rep 1, DFW) is an outlier, not a repeated regression. Same-colo IAD is much faster when it appears (off get p50 28, on health p50 25) — the floor is still the RPC.

**Kept:** the reconnect is eliminated with no p50 regression and a cheap heartbeat. Waterfall: `/workspace/t100u-waterfall-after-idle-get.png` (before `dc102ffc…` EWR, CONNECT 4.40 ms, Worker 50 ms; after `e3ac9c2f…` DFW, keep-alive, no CONNECT, Worker 90 ms — totals are not comparable across entry colos; the structural change is the missing CONNECT bar).

Warm POST is unchanged, as expected (already keep-alive): `/workspace/t100u-waterfall-warm-post.png` (before `4a855e1a…` and after `7d937090…`, both Worker 53 ms, one `pg INSERT`, no `storage.sync`). After-change Worker-clock warm POST, c=1 n=20, three repeats, ATL→IAD: p50 36, 36, 39 ms.

### R2 — not on the warm path; do not change restore

Warm requests do not touch R2 (image is already in memory / the DO). After this deploy, a snapshot restore (`fromSnapshot: true`, gen 40, ~84 MiB) reported `boot.totalMs=117` with `imageMs`, `dataDiskMs`, `admitMs`, `restoreMs`, and `startShMs` all also 117, so these counters cannot split R2 vs SQLite vs restore. The public `/health` that triggered it was 1633 ms client (entry ATL) — most of that is Worker / isolate and Worker→DO, not a multi-second R2 load. An evicted-isolate resume earlier in the collection had `ensureWeb` 176 ms (in the range of prior snapshot-resume 92–186 ms). Do not change how snapshot restore pulls from R2 on this evidence. No R2 work shipped.

### Hugepages — no page-fault or TLB-ish work in the guest traces

No page-fault, TLB, or THP spans in the 83 traces (kotel is off for fastapi; guest idle is timer / host wake only). Cost of dirty 8 KiB blocks is unchanged. No hugepage work shipped.

### Workers Cache — real TTL for `/docs` and `/openapi.json` (shipped); data stays max-age=0

Collapse with `max-age=0, must-revalidate` is already live for data routes. `/docs` and `/openapi.json` are static (DO ~4.5–5 ms, Worker ~29–39 ms, almost all Worker→DO). They now send `Cache-Control: public, max-age=300`. Cold-restore assets (the ~84 MiB snapshot, erofs) are not Worker-response bodies and do not belong in this cache; not changed.

**A/B, production, 3 serial bursts (8 GETs `/docs` each), matching colos, client clock** (a HIT never reaches the Worker, so there is no Worker-clock number):

| colo | first (MISS) client ms | HIT n | HIT p50 / p90 client ms | `Cache-Control` |
|---|---:|---:|---:|---|
| ATL | 674.6 | 7 | 232.3 / 554.2 | `public, max-age=300` |
| DFW | 619.8 | 15 | 250.5 / 501.2 | `public, max-age=300` |

Overall HIT n=22, p50 250.5, p90 501.2. Origin Worker totals on the two MISSes were 43 ms (ATL, `469c886e…`) and 103 ms (DFW, `80cca7e2…`); HITs produced no new origin traces. Client HIT p50 is still ~230–250 ms from this box because box-to-edge RTT dominates; the origin (Worker+DO) is skipped. **Kept.** Data routes still `max-age=0, must-revalidate`.

## What shipped

- PRs: [#43](https://github.com/ivarvong/unkernel-worker/pull/43) squash `bac3e58c98782abc611f2a26dd51038d67f416d6` (bridge keep, `/docs`+`/openapi` TTL, `x-uk-colo`); [#44](https://github.com/ivarvong/unkernel-worker/pull/44) squash `3a43495bc3879f7dcb53564f7257c91ddaa7eede` (arm the heartbeat from each `#webFetch`, so a deploy that does not reboot the DO still arms it).
- Prod Worker `unkernel-redis-poc` only. Current Version ID: `8b219ccb-f05b-48dc-bacc-5f96fcebc59f` (after #44). Intermediate after #43: `4fff7796-b16e-40e8-9ff6-96b89f4b4b9a`.
- Waterfalls: `/workspace/t100u-waterfall-after-idle-get.png`, `/workspace/t100u-waterfall-warm-post.png` (copies under this directory).
- Not shipped: R2/restore changes, hugepages, dropping `webTraceWorker`, TTL on data routes, `caches.default`.
