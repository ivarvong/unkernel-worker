# Resource traces: CPU, memory, swap and I/O over time

`restrace` (src/restrace.ts, tools/restrace/restrace.c) records, about once per second for the life of a `/run/` (and
every `/run/`-mode CI job), the guest's /proc/meminfo, /proc/vmstat deltas, /proc/stat CPU deltas, PSI
(/proc/pressure/{cpu,memory,io}; the kernel has PSI), /proc/diskstats deltas per disk and the top processes by RSS and
CPU. The sampler is a 56 KB static aarch64 C program that writes one JSON line per sample to /dev/console; the host
takes those lines out of the console stream and stamps each with its own arrival clock (`ht`) and host counters
(R2/golden chunks and bytes fetched, block reads, rows written, isolate wasm MiB, guest idle wall). Every sample is on
both clocks: `gt` (guest CLOCK_MONOTONIC) and `ht` (host). Off unless requested:

```sh
curl -X POST .../run/<vm> -d '{"cmds":["..."],"memoryMiB":96,"restrace":{"periodMs":1000,"inline":true}}'
# CI: {"restrace": true} in a /ci/run spec -> GOLDEN restrace/ci-<run>-j<idx>-<MiB>.ndjson
node tools/restrace-chart.mjs reply.json out.svg [--clock host|guest]; rsvg-convert -o out.png out.svg
./e2e.sh --restrace --only restrace
```

Charts: memory stacked (anon, file cache, kernel/other, free) with swap used, zswap pool and swap cache as lines;
major faults and swap pages/s; disk and golden-fetch MB/s; CPU shares per sample with the host's idle-wait share;
top processes' RSS. x is the host clock; red dashed lines are the command's start and end.

## Verification (measured, 2026-12-01; 96 MiB guest, MemTotal 83.6 MiB)
| check | expected | local (workerd) | production |
|---|---|---|---|
| 150 MiB incompressible hog | anon climbs to the limit, the rest swaps out | anon peak 57.9-64.8 MiB, MemAvailable 0, swap peak 151 MiB, pswpout 36,616 pages (143 MiB), peak 30,585 pages/s | anon peak 61.2 MiB, swap peak 152 MiB, pswpout 37,110 pages, peak 14,540 pages/s, iowait 76-100% while swapping out |
| e2e `restrace`: sampled pswpout vs the guest's own /proc/vmstat delta | equal | 37,124 vs 37,124 (PASS); with the vmstat key misspelt by hand: FAIL "sampled pswpout 0 vs guest /proc/vmstat 36648 pages" | not run |
| dd 64 MiB after drop_caches | 64 MiB read | 131,072 sectors = 64.0 MiB in one interval | 64 MiB in one interval (67.3 MB/s) |
| CPU spin (timeout 8) | ~100% user | 8 samples at 99-100% user | 100% user, but sample intervals stretched to 1.4-2.0 s and the 8 s timeout lasted ~11 s |
| sampler overhead, awk loop, n=3 off/on | small | off 49.3/50.0/50.4 s, on 49.8/50.3/51.6 s (+0.6% median, inside spread); sampler CPU 172-176 ms per 50 s (0.35%) | off 60.0/61.1/55.1 s, on 58.9/55.8/55.7 s (noise ±5%, ran next to CI load); sampler CPU 76-79 ms |

![hog](restrace/verify-hog.png)

Finding from verification: in production a CPU-bound guest's tick accounting falls behind: a 1.4 s guest interval got
10-15 /proc/stat ticks instead of ~140. Shares are therefore computed per sample and weighted by the guest interval (the
reply's summary does this); summed ticks under-count busy time by up to about 4x on the mpl jobs (tick-weighted user
9-15% vs interval-weighted 29-56%).

## mpl CI jobs by guest size (production, measured)
Golden built by the CI recipe (platform run, mpl 8befb5c); 11 jobs x 64/96/112 MiB as one /ci/run, `/run/` mode,
sampler on, one attempt unless noted. "job wall" is the CI's job time; "sampled s" is the command's host-clock span.
PSI totals are seconds of stall (some/full). "host idle-wait" is the host's idle wall (guest waiting on I/O) as a share of
the sampled span. test:conic was meant as the short job but runs 316 s at 112 MiB and hit the 300 s CPU limit at 64 and
96. The three compare jobs at 64 MiB hit the 420 s wall timeout (the samples are from that first attempt); the run was
cancelled during their retries.

| job | guest MiB | state | job wall s | sampled s (host) | peak anon MiB | peak file cache MiB | peak swap used MiB | swap-in pages | swap-out pages | major faults | PSI mem some s | PSI mem full s | PSI io some s | user % | iowait % | idle % | host idle-wait % of wall | golden fetched MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| compare[0:22] | 64 | pass | 375.5 | 372.654 | 24.3 | 32.8 | 56.0 | 21895 | 19281 | 59925 | 208.9 | 194.9 | 361.4 | 7 | 56 | 36 | 95 | 4548.5 |
| compare[0:22] | 96 | pass | 180.8 | 177.747 | 38.5 | 55.1 | 21.8 | 303 | 2356 | 1549 | 28.5 | 23.3 | 98.8 | 42 | 40 | 18 | 53 | 438.0 |
| compare[0:22] | 112 | pass | 134.1 | 131.319 | 44.9 | 65.1 | 20.5 | 18 | 505 | 1345 | 12.5 | 10.4 | 56.6 | 55 | 31 | 13 | 43 | 356.2 |
| compare[164:187] | 64 | timeout(420 s) | - | None | 25.3 | 32.8 | 58.8 | 31961 | 18165 | 66445 | 271.1 | 220.0 | 408.3 | 13 | 55 | 32 | 88 | 4649.2 |
| compare[164:187] | 96 | pass | 181.9 | 178.847 | 38.7 | 55.6 | 31.9 | 1047 | 4838 | 2899 | 64.1 | 52.8 | 131.7 | 29 | 50 | 20 | 68 | 645.6 |
| compare[164:187] | 112 | pass | 166.5 | 163.388 | 44.7 | 64.9 | 19.7 | 7 | 316 | 1374 | 13.2 | 9.6 | 66.1 | 61 | 27 | 12 | 38 | 362.1 |
| compare[240:241] | 64 | pass | 209.1 | 206.285 | 26.9 | 32.9 | 91.5 | 11893 | 13476 | 17225 | 73.7 | 50.7 | 195.8 | 42 | 32 | 25 | 57 | 1505.1 |
| compare[240:241] | 96 | pass | 149.7 | 146.972 | 50.9 | 54.8 | 69.5 | 1550 | 4798 | 4989 | 83.3 | 24.1 | 132.5 | 56 | 26 | 18 | 43 | 666.6 |
| compare[240:241] | 112 | pass | 100.9 | 98.32 | 59.5 | 64.9 | 60.1 | 802 | 2786 | 2546 | 45.2 | 21.7 | 82.6 | 41 | 39 | 20 | 59 | 504.7 |
| compare[255:256] | 64 | pass | 273.7 | 270.809 | 25.6 | 33.2 | 103.5 | 18648 | 20531 | 28633 | 116.4 | 83.7 | 262.1 | 37 | 42 | 21 | 62 | 2205.6 |
| compare[255:256] | 96 | pass | 173.4 | 170.539 | 47.9 | 55.4 | 87.7 | 2270 | 6972 | 7677 | 97.9 | 40.5 | 152.3 | 48 | 34 | 18 | 50 | 779.8 |
| compare[255:256] | 112 | pass | 119.2 | 116.182 | 61.0 | 64.7 | 70.9 | 2814 | 5898 | 4486 | 43.7 | 23.2 | 94.3 | 35 | 41 | 23 | 64 | 576.0 |
| compare[260:261] | 64 | pass | 310.9 | 307.702 | 27.0 | 33.6 | 126.9 | 36374 | 33359 | 48067 | 119.9 | 92.4 | 286.7 | 36 | 40 | 24 | 63 | 2994.5 |
| compare[260:261] | 96 | pass | 220.3 | 217.488 | 50.1 | 53.8 | 112.6 | 8814 | 20279 | 10904 | 113.8 | 45.5 | 200.9 | 53 | 31 | 15 | 44 | 938.2 |
| compare[260:261] | 112 | pass | 138.1 | 135.206 | 60.5 | 64.8 | 100.3 | 3414 | 11650 | 7881 | 64.0 | 33.5 | 111.7 | 40 | 40 | 19 | 57 | 759.5 |
| compare[407:416] | 64 | pass | 221.3 | 218.147 | 21.2 | 33.1 | 47.1 | 6804 | 9038 | 22810 | 107.3 | 96.3 | 213.2 | 9 | 54 | 36 | 93 | 2222.9 |
| compare[407:416] | 96 | pass | 94.0 | 91.058 | 34.2 | 55.1 | 18.1 | 154 | 892 | 1398 | 15.4 | 13.6 | 58.1 | 35 | 41 | 23 | 63 | 401.0 |
| compare[407:416] | 112 | pass | 85.8 | 82.978 | 38.8 | 64.8 | 7.1 | 0 | 0 | 1198 | 10.1 | 7.6 | 48.5 | 40 | 38 | 22 | 56 | 328.9 |
| compare[456:463] | 64 | pass | 277.2 | 273.999 | 23.4 | 33.4 | 68.4 | 18546 | 15573 | 31245 | 133.4 | 107.4 | 262.9 | 15 | 49 | 35 | 84 | 2456.3 |
| compare[456:463] | 96 | pass | 152.4 | 149.297 | 40.8 | 55.0 | 41.9 | 1227 | 4044 | 3525 | 57.0 | 50.9 | 121.3 | 23 | 53 | 24 | 76 | 635.9 |
| compare[456:463] | 112 | pass | 114.8 | 111.615 | 50.3 | 64.8 | 21.5 | 294 | 1734 | 1493 | 28.3 | 24.9 | 79.4 | 29 | 47 | 24 | 70 | 432.8 |
| compare[46:72] | 64 | timeout(420 s) | - | None | 22.7 | 32.9 | 57.4 | 21276 | 13745 | 59569 | 238.5 | 224.1 | 408.4 | 7 | 57 | 36 | 95 | 4460.0 |
| compare[46:72] | 96 | pass | 155.1 | 152.183 | 38.3 | 55.1 | 21.5 | 296 | 2250 | 1558 | 22.1 | 18.7 | 80.5 | 49 | 36 | 15 | 51 | 431.7 |
| compare[46:72] | 112 | pass | 152.1 | 150.003 | 47.4 | 64.7 | 20.1 | 7 | 510 | 1344 | 16.1 | 14.0 | 61.1 | 58 | 29 | 12 | 41 | 362.5 |
| compare[72:95] | 64 | timeout(420 s) | - | None | 23.3 | 32.7 | 53.3 | 14773 | 13900 | 51111 | 234.9 | 212.6 | 408.7 | 9 | 56 | 34 | 93 | 4231.8 |
| compare[72:95] | 96 | pass | 185.7 | 182.512 | 42.4 | 55.1 | 24.1 | 288 | 2288 | 1836 | 39.6 | 34.9 | 120.4 | 37 | 45 | 18 | 63 | 507.2 |
| compare[72:95] | 112 | pass | 160.0 | 157.043 | 42.7 | 64.7 | 14.8 | 0 | 0 | 1314 | 13.1 | 10.3 | 56.4 | 63 | 25 | 12 | 34 | 349.5 |
| test:conic | 64 | limit | 340.5 | - | - | - | - | - | - | - | - | - | - | - | - | - | - | - |
| test:conic | 96 | limit | 326.0 | - | - | - | - | - | - | - | - | - | - | - | - | - | - | - |
| test:conic | 112 | pass | 316.0 | 313.96 | 32.1 | 62.7 | 7.7 | 0 | 0 | 955 | 4.3 | 4.3 | 34.8 | 88 | 7 | 4 | 11 | 290.8 |
| test:libm-equiv | 64 | pass | 327.7 | 221.298 | 14.8 | 36.1 | 23.3 | 718 | 4939 | 2195 | 18.2 | 17.4 | 66.3 | 70 | 16 | 13 | 30 | 575.7 |
| test:libm-equiv | 96 | pass | 183.5 | 180.692 | 22.1 | 54.6 | 9.3 | 0 | 0 | 1118 | 3.2 | 3.2 | 35.4 | 80 | 12 | 8 | 20 | 317.4 |
| test:libm-equiv | 112 | pass | 205.1 | 201.998 | 26.8 | 63.9 | 5.9 | 0 | 0 | 871 | 1.2 | 1.2 | 35.7 | 82 | 11 | 6 | 18 | 283.5 |


Two longest jobs at each size:

![compare[260:261] at 64 MiB](restrace/compare260-261-64.png)
![compare[260:261] at 96 MiB](restrace/compare260-261-96.png)
![compare[260:261] at 112 MiB](restrace/compare260-261-112.png)
![compare[255:256] at 64 MiB](restrace/compare255-256-64.png)
![compare[255:256] at 96 MiB](restrace/compare255-256-96.png)
![compare[255:256] at 112 MiB](restrace/compare255-256-112.png)

## Conclusions (from the table above; n=1 per job and size)
- **compare jobs need 112 MiB or more; 64 MiB is ruled out.** 96 to 112 MiB saved 3 to 82 s per compare job (median 38 s,
  n=9; measured); 64 to 96 MiB saved 59 to 195 s where both passed. At 64 MiB, 3 of 9 compare jobs did not finish in 420 s.
- **Memory goes to node's heap (anon 21-61 MiB) and whatever is left is page cache** (peak file cache 33 / 55 / 65 MiB at
  64 / 96 / 112 MiB: the cache is the remainder, not the need). Swap-in at 112 MiB is 0-3,414 pages per compare job; at
  64 MiB 6,804-36,374 pages with 17-66 thousand major faults.
- **Waiting dominates the compare jobs, even at 112 MiB**: user 35-63%, iowait 25-47%, host idle-wait 34-70% of the
  span, and the guest re-fetched 330-760 MB of golden data per job (1.5-4.6 GB at 64 MiB). The CPU-bound tests
  (libm-equiv, conic) are 70-88% user and do not get faster with memory (libm-equiv 184 s at 96, 205 s at 112).
- Production also refused a 112 MiB guest once (isolate budget 110 MiB with a 64 MiB kernel already live); the CI retried.

Changes the charts argue for:
1. **Guest RAM per job class**: compare-class jobs at 112-128 MiB, CPU-bound tests at 96. Measured saving at 112 vs 96:
   median 38 s per compare job. 128 MiB not measured.
2. **Serve lazy golden reads from memory or SQLite instead of re-fetching** (larger isolate chunk cache, smaller chunks,
   or import the golden to the shard): 330-760 MB fetched per job at 112 MiB against a few hundred MB of working set;
   estimated saving up to the host idle-wait share (34-70% of the span), not measured.
3. **Readahead/prefetch of node and fixtures into the image's page cache** (keep page cache in warm images): major
   faults 1.2-7.9 thousand per compare job at 112 MiB; estimated, not measured.

## Not done
- Samplers on job-API hops and on traced web exec (pi on a warm VM) are not wired; the pi workload was not measured.
- Host-side guest instructions: the kernel does not expose the kwemu counter here (`insns` absent).
- 128 MiB guests not run (CI caps guests at 128, but the isolate budget is 110 MiB).
