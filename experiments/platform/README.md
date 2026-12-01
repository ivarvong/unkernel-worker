# platform drop: unkernel CI as a CI platform (2026-11-29)

- `platform-on-sec.diff`: against base-d9a5fa5a with the current `drops/sec/sec.diff` applied. 16 files, +2003/-25. A dry run of `patch -p1` applies cleanly on base+sec. **This is the one to merge.**
- `platform.diff`: the same, against base-d9a5fa5a alone (it includes the sec drop).
- The design and the config format are in `cf-worker/src/platform/README.md`, which is part of the diff.
- Evidence is in `evidence/`.

Typecheck: tsc 7.0.2 with strict and noUncheckedIndexedAccess over ci-entry.ts and everything it imports, against the generated workers types. 0 errors.

## Files

**New: `src/platform/`**
- config.ts: the config format, the built-in mpl/tape/ply configs, the generators, the golden key and build steps, and the per-job command.
- github.ts: read-only GitHub access.
- registry.ts: the `Platform` DO.
- routes.ts, ui.ts, gc.ts.
- README.md.

**ci.ts: small edits, each marked "CI platform"**
- RunSpec gains `vmPrefix` and `fullLogs`.
- `start(runId, spec, secrets?)`: secrets are kept out of the spec and deleted when the run ends or is cancelled.
- Run-mode jobs pass `{outMax, env}` to selftest. Job-mode jobs pass `outMax`.
- `#keepLog`, `logs(after)` and `dropLogs(upto)`.
- `checkSpec` is now exported. The registry calls it, because it starts runs over RPC and bypasses ciFetch.
- A "guest disk error" with no host-side save error is retried only once.

**index.ts**
- selftest takes a 5th argument, `opts {outMax ≤ 960000, env}`. env names and sizes are validated.
- New `diskInfo()`: databaseSize, blocks and golden. It needs no kernel boot.
- New `diskWipe()`: deleteAll, refused while the VM is busy. Only GC execute uses it.

**job.ts**
- JobSpec gains `outMax`: how many bytes of the output's end go into outTail.

**ci-entry.ts**
- Exports `Platform`. fetch is `platformFetch`, and there is a new `scheduled` handler.

**platform-worker/{vm,ci}/cloudflare.config.ts**
- Configs for my test workers, `unkernel-platform` and `unkernel-platform-ci`.
- For production, unkernel-ci needs:
  - the `Platform` DO export (a new class, so a migration);
  - `GOLDEN` R2;
  - a `*/5 * * * *` cron;
  - the VM_PREFIX, POOL_PREFIX, MAX_CONCURRENT_RUNS, MAX_SHARDS and GC_EXECUTE text vars.

## Deployed (test workers only; no production deploys)

- `unkernel-platform`: a copy of the VM Worker with its own VM namespace. VM ids are `platform-*`. Gated by the same tokens: cf-worker/.env copied, never printed. Last version bf2a1c52, plus 71c961dc with the sec block.ts and vsock.ts sync.
- `unkernel-platform-ci`: CI plus the platform. It runs a 5-minute cron, binds GOLDEN (unkernel-golden) and PROD_VM. PROD_VM is used only for idFromName in /ci/gc/ids and is never called. Last version bec39183.

## Bug found in the sec drop (already fixed upstream)

The first sec.diff checked `Number.isSafeInteger(off)` before the FLUSH exemption, so every guest flush got EINVAL. I hit it on my workers: a golden-imported shard failed with `EXT4-fs (wdb): error loading journal` and had no /data. My block-request trace showed `op=2 off=9.44e21 bytes=0`. The current sec.diff fixes it (reliab found it too), and my copy uses the current version.
