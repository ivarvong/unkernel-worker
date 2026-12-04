# vmmem: why a warm pi VM's second prompt is bimodal, and what guest size fixes it

Scripts behind PR #50's variant table. They drive a deployment through a traced client `tr.py` (not included: it holds the
deployment URL and token; it writes `raw/<name>.ndjson` as `<client ms> <line>` per streamed line, like tools/trace-waterfall.mjs reads).

- `s3.py`: the guest probe run before and after each prompt (meminfo, vmstat, pi's VmRSS/VmSwap, diskstats), and the parser that turns
  one traced exec into a record: first text, saves, sync ms, range fetches, disk.flush/disk.save points, guest counter deltas.
- `mk.py <name> <MiB> <dropCaches 1|0> [NODE_OPTIONS]` (env PRE: a command before the snapshot): a warm image at a guest RAM size:
  disk-only clone of an existing image (`POST /warm/<img>/clone {vm, diskOnly: <MiB>}`), cold boot + pistart, one warm-up prompt,
  `POST /warm/<name> {vm, dropCaches}`.
- `rb.py <tag> <rounds> <variant,...> [idleS]`: per round and variant, a fresh range clone, a warm-up prompt A, the variant's guest setup,
  the measured prompt B (and C after idle). One line per prompt into r3.ndjson.
- `agg3.py [tags]`: the variant table (slow = first text > 5 s; cold clones excluded). `tally.py`: model requests and tokens per vm ledger.
