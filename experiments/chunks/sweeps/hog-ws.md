# hog-ws (local cf dev, run 27i8wj)

workload hog, golden mpl-8befb5c-v3s, instances 2, base {"memoryMiB":96,"swapMiB":1024,"zswap":true}

Local: wall, busy and sync latency do not carry over to production (Mac ~197 MIPS vs prod 90-100; local SQLite fsync); storage timeouts, platform resets and clock freezes do not occur locally. rss_peak_mb is the workerd process (all its isolates). Rows, stored bytes and $ from rows do carry over.

| point | pass | layout | wall_s | busy_s | rows_written | rows_prepare | rows_read | golden_gets | golden_mb | stored_mb | usd | usd_rows | rss_peak_mb | rss_delta_mb | host_over_guest_mb | host_disk_peak_mb | swap_out_gib | swap_in_gib | rows_per_gib_swapout | read_p50_ms | read_p99_ms | sync_p50_ms | sync_p99_ms | jobs | passed | failed | resets | hops | flag |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| c64-ws40 | cold | c64 | 6 | 6 | 133 | 53 | 4972 | 1527 | 99.2 | 1 | 0.0007 | 0.0001 | 448 | 288 | 192 | 17.7 | 0 | 0 |  | 2 | 24 | 2 | 5 | 1 | 1 |  | 0 | 0 | RSS>128MB headroom |
| c64-ws80 | cold | c64 | 15 | 15 | 11291 | 53 | 73921 | 2796 | 182.3 | 95.1 | 0.0124 | 0.0113 | 699 | 547 | 451 | 27.3 | 0.106 | 0.081 | 106016 | 0 | 17 | 4 | 35 | 1 | 1 |  | 0 | 0 | RSS>128MB headroom |
| c64-ws160 | cold | c64 | 32 | 30 | 29489 | 53 | 195923 | 3584 | 234 | 182.8 | 0.031 | 0.0295 | 813 | 364 | 268 | 27.5 | 0.253 | 0.239 | 116396 | 0 | 16 | 6 | 42 | 1 | 1 |  | 0 | 0 | RSS>128MB headroom |
| c64-ws320 | cold | c64 | 52 | 49 | 44931 | 53 | 269659 | 3766 | 245.8 | 352.4 | 0.0466 | 0.0449 | 832 | 132 | 36 | 27.7 | 0.439 | 0.431 | 102156 | 0 | 10 | 7 | 98 | 1 | 1 |  | 0 | 0 |  |
| log-ws40 | cold | log | 11 | 11 | 72 | 53 | 48 | 318 | 331.5 | 0.4 | 0.0002 | 0.0001 | 825 | 0 | -96 | 16.9 | 0 | 0 |  | 0 | 22 | 1 | 64 | 1 | 1 |  | 0 | 0 |  |
| log-ws80 | cold | log | 13 | 13 | 547 | 53 | 23326 | 780 | 810.7 | 112 | 0.0009 | 0.0005 | 848 | 39 | -57 | 23.2 | 0.103 | 0.08 | 4774 | 0 | 18 | 1 | 75 | 1 | 1 |  | 0 | 0 |  |
| log-ws160 | cold | log | 42 | 42 | 1554 | 53 | 102706 | 1041 | 1080 | 222.7 | 0.0021 | 0.0016 | 862 | 15 | -81 | 23.5 | 0.251 | 0.235 | 5978 | 0 | 20 | 2 | 121 | 1 | 1 |  | 0 | 0 |  |
| c64-ws640 | cold | c64 | 132 | 132 | 100674 | 53 | 602841 | 4736 | 309.2 | 663.9 | 0.1032 | 0.1007 | 850 | 63 | -34 | 27.6 | 1.371 | 0.777 | 73404 | 0 | 20 | 6 | 65 | 1 | 1 |  | 0 | 0 |  |
| log-ws320 | cold | log | 49 | 49 | 1439 | 53 | 122042 | 914 | 949.6 | 468.9 | 0.002 | 0.0014 | 895 | 33 | -63 | 23.5 | 0.436 | 0.427 | 3177 | 0 | 14 | 5 | 131 | 1 | 1 |  | 0 | 0 |  |
| log-ws640 | cold | log | 132 | 129 | 6727 | 53 | 341693 | 1635 | 1685.7 | 666.6 | 0.0079 | 0.0067 | 967 | 117 | 21 | 23.5 | 1.367 | 0.775 | 4881 | 0 | 11 | 20 | 135 | 1 | 1 |  | 0 | 0 |  |
