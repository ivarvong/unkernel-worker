# prod-bench https://<worker> (1d7fcce0-c5f9-429c-a8bb-22b0bd97a576, 2026-12-03T16:43:22.989Z)

| suite | rc | PROD s | NATIVE s | native is | resets (VM/Loader/recycles) | reroutes | peak VMs | jobs pass/total | memo hits/runs | knode view max | ck files marked / pack hits / misses |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ci-cold | 1 | 61 | 154 | GHA mpl CI 154 s | 1 (0/1/0) | 6 | 57 | 95/97 | 0/97 | 3.1 MB | 76394 / 569 / 0 |
| ci-warm | 1 | 36.7 | 154 | GHA mpl CI 154 s | 1 (0/1/0) | 0 | 3 | 95/97 | 93/4 | 3.1 MB | 96 / 3 / 0 |
| ci-neg | 1 | 44.8 | — | must exit 1 | 1 (0/1/0) | 0 | 4 | 94/97 | 93/4 | 3.1 MB | 106 / 6 / 0 |
