# seqwrite (local cf dev, run 26m0ff)

workload seqwrite, golden mpl-8befb5c-v3s, instances 4, base {}

Local: wall, busy and sync latency do not carry over to production (Mac ~197 MIPS vs prod 90-100; local SQLite fsync); storage timeouts, platform resets and clock freezes do not occur locally. rss_peak_mb is the workerd process (all its isolates). Rows, stored bytes and $ from rows do carry over.

| point | pass | layout | wall_s | busy_s | rows_written | rows_prepare | rows_read | golden_gets | golden_mb | stored_mb | usd | usd_rows | rss_peak_mb | rss_delta_mb | host_over_guest_mb | host_disk_peak_mb | sync_p50_ms | sync_p99_ms | jobs | passed | failed | resets | hops | flag |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| c256 | cold | c256 | 2 | 1 | 106 | 53 | 126 | 0 | 0 | 3.1 | 0.0001 | 0.0001 | 684 | 0 | -96 | 15.2 | 2 | 25 | 1 | 1 |  | 0 | 0 |  |
| c64 | cold | c64 | 3 | 3 | 120 | 53 | 166 | 0 | 0 | 0.9 | 0.0001 | 0.0001 | 509 | 29 | -67 | 13.7 | 1 | 11 | 1 | 1 |  | 0 | 0 |  |
| log | cold | log | 1 | 1 | 71 | 53 | 46 | 0 | 0 | 0.2 | 0.0001 | 0.0001 | 612 | 1 | -95 | 12.9 | 0 | 1 | 1 | 1 |  | 0 | 0 |  |
| c4096 | cold | c4096 | 3 | 3 | 96 | 53 | 110 | 0 | 0 | 26.5 | 0.0001 | 0.0001 | 656 | 6 | -90 | 17.2 | 12 | 36 | 1 | 1 |  | 0 | 0 |  |
| c1024 | cold | c1024 | 4 | 4 | 99 | 53 | 117 | 0 | 0 | 8.7 | 0.0001 | 0.0001 | 673 | 25 | -71 | 16.9 | 5 | 35 | 1 | 1 |  | 0 | 0 |  |
| log4 | cold | log4 | 2 | 1 | 71 | 53 | 46 | 0 | 0 | 0.2 | 0.0001 | 0.0001 | 510 | 2 | -94 | 12.9 | 0 | 1 | 1 | 1 |  | 0 | 0 |  |
