# sec drop: security review of unkernel CI for untrusted PRs (2026-11-29)

Diff: `sec.diff`, against `base-d9a5fa5a/`. Apply it with `cd base-d9a5fa5a && patch -p1 < ../drops/sec/sec.diff`; a dry run applies cleanly.
- 10 files changed, +235/-61.
- No new tsc errors compared with the base (same flags, same type file).
- esbuild bundles both entrypoints.
- Nothing was deployed. All testing was local `cf dev` on ports 8811 and 8812, with throwaway local tokens. The `.dev.vars` files were deleted afterwards.

## Behaviour changes the integrator must know about

1. **Egress is strict by default.** With the `EGRESS` var unset, guests get:
   - DNS only for registry.npmjs.org, github.com, codeload.github.com, objects.githubusercontent.com and dl-cdn.alpinelinux.org.
   - Raw TCP only to addresses those lookups returned, and only on ports 80 and 443.
   - The gateway allows only those hosts, and only GET and HEAD.
   - Private, link-local and CGNAT ranges are always refused.

   Options:
   - `EGRESS=open` restores the old behaviour, for trusted operator VMs only.
   - `EGRESS="h1,h2,.suffix;80,443"` sets a custom allowlist.

   Golden builds and the mpl suite only need what the default allows. Checked: npm via the gateway, codeload.github.com, github.com, dl-cdn. **api.cloudflare.com and `*.workers.dev` are no longer reachable by default**, so the cfcli experiments need `EGRESS=open` on their own worker.
2. **`?t=<RUN_TOKEN>` is no longer accepted on /ci/.**
   - The start reply's `html` link carries `?v=<HMAC(RUN_TOKEN, "view:"+runId)>`, which reads only that run (GET JSON or HTML).
   - The scratchpad `ci/watch.sh` and `show.sh` scripts that use `?t=` should switch to the bearer header.
3. **Golden disks are immutable unless the request passes `{"replace": true}`.**
   - Chunks now live under `golden/<name>/<exportId>/`, and the manifest's `prefix` field points at them, so a replace is atomic.
   - Old manifests without `prefix` still import.
   - Exporting from a `ci-*` VM is refused with 403.
4. **/ci/run validates the spec.**
   - golden name, 1 to 1000 jobs, string lengths, and regions must come from a known list.
   - memoryMiB is clamped to 48-128, timeoutSec to 30-3600, maxHops to 1-50.
   - VM.selftest clamps its own arguments too, because it is also reached over RPC.
5. `/vm/run-*` returns 404. Those are the /run/, /job/ and CI objects, not terminals.
6. Cancelling a run now releases the pool lock. Before, the lock was never released.

## Evidence (local)

| Check | Base d9a5fa5a | With the diff |
| --- | --- | --- |
| Guest `nc` to a LAN listener (192.168.1.113:18611) | received `EXFIL-from-guest-841984c6-...` | nc rc=1, nothing received |
| Guest gateway to api.cloudflare.com, `*.workers.dev` | 200, and 502 (relayed) | 403, 403 |
| Guest DNS for `exfil-<ts>.example.com` | resolved through public DoH (code: net.ts lookup) | NXDOMAIN without leaving the host |
| 32 MiB chunked POST to 192.0.2.80, workerd RSS (only my process) | 251 MB to **2,617 MB** | 252 MB to 382 MB (control boot alone: 356 MB), 413 at 8 MiB |
| POST through the gateway | relayed | 405 |
| npm, codeload and github.com, dl-cdn | 200 | 200 |
| CI `?t=RUN_TOKEN` | accepted | 401 |
| `?v=` key: own run / other run / cancel | n/a | 404 (auth passed, no such run) / 401 / 401 |
| golden export from vm `ci-p-0` | allowed | 403 |
| golden `../x/y`, 5000 jobs, bad region | accepted | 400 each |

- The core PoCs in `scratchpad/sec-core/` (by a sub-agent) were rerun against the patched tree:
  - MSS 0: before, 2M frames in one call, still looping; after, it returns normally with 2 frames.
  - Block bytes=0 with a 2^48 segment: before, 24,576 blocks were written past the end of the disk, RSS +311 MiB; after, rc -22, 0 blocks.
  - vsock len 2^32-1: before, a 4 GiB allocation; after, 0.
  - WASI n=2^31: before, 1.1 GB RSS; after, a RangeError in 0 ms.
  - Gateway 100 MiB: before, RSS 638 MiB; after, 54 MiB.
- Golden round trip with fakes (`scratchpad/sec-test/golden.test.mts`): overwrite is refused, a replace gets a new prefix, and the import reads the replacement.

## Correction, 2026-11-29: FLUSH was rejected (found by reliab)

- **Bug:** the first version of this drop checked `Number.isSafeInteger(off)` before the OP_FLUSH exemption. Linux leaves a flush's sector unset, so every guest FLUSH got EINVAL and data-disk saves silently never happened (synced:false, 0 saves).
- **Fixed:** the offset and length checks skip FLUSH.
- **Also fixed, same pattern:**
  - The 16 MiB and 4096-segment caps applied to DISCARD and WRITE_ZEROES. kwblk allows those up to UINT_MAX bytes (patch 0018: `max_hw_discard_sectors` and `max_write_zeroes_sectors`), so fstrim and zeroout could have failed. The caps now apply to READ and WRITE only; kwblk itself caps those at 512 KiB and 128 segments.
  - vsock_send rejected a zero-length packet whose data pointer was out of range. It now checks the data pointer only when len > 0.
- **Rechecked, no change needed:**
  - `net_send` > 65550: the kwnet maximum frame is 14 + 65535 = 65549.
  - IP total length < ihl: TSO frames stay ≤ 64 KiB with no BIG TCP, so tot_len is never 0.
  - netRx cap, MSS clamp, WASI caps (IOV_MAX 1024, 4096 subscriptions, 4096-byte paths).
  - net.ts egress and gateway, already tested end to end.
- **Regression test:** `regress-sync.sh <cf-worker dir> [port]`. It starts a fresh `cf dev`, POSTs /run/ with `echo base | sudo tee /data/base.txt; sync` on a fresh VM, and requires synced:true, saves ≥ 1 and the file read back.
  - Fixed tree: synced:true, saves 6, exit 0.
  - The previous (buggy) drop: synced:false, saves 0.
- The block PoC still gives rc -22 with 0 blocks. The diff applies, and there are no new tsc errors.
