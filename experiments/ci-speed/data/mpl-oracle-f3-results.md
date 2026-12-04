# prod-bench https://<worker> (1d7fcce0-c5f9-429c-a8bb-22b0bd97a576, 2026-12-03T16:46:40.162Z)

| suite | rc | PROD s | NATIVE s | native is | resets (VM/Loader/recycles) | reroutes | peak VMs | jobs pass/total | memo hits/runs | knode view max | ck files marked / pack hits / misses |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ci-cold | 1 | 60.8 | 154 | GHA mpl CI 154 s | 1 (0/1/0) | 5 | 57 | 95/97 | 0/97 | 3.1 MB | 76562 / 562 / 0 |
| ci-warm | 1 | 36.6 | 154 | GHA mpl CI 154 s | 1 (0/1/0) | 0 | 3 | 95/97 | 93/4 | 3.1 MB | 96 / 3 / 0 |
| ci-neg | 1 | 36.1 | — | must exit 1 | 1 (0/1/0) | 0 | 4 | 94/97 | 93/4 | 3.1 MB | 106 / 6 / 0 |
