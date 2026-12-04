| run | suite | rc | wall s | jobs pass/total | fails | memo hits/ran | VM resets | Loader resets | recycles | reroutes | peak VMs | VM view max MB | negOk | versions |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| f2 | ci-cold | 1 | 61 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 0/97 | 0 | 1 | 0 | 6 | 57 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f3 | ci-cold | 1 | 60.8 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 0/97 | 0 | 1 | 0 | 5 | 57 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f4 | ci-cold | 1 | 88.1 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 0/97 | 0 | 1 | 0 | 4 | 57 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f2 | ci-warm | 1 | 36.7 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 3 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f3 | ci-warm | 1 | 36.6 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 3 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f4 | ci-warm | 1 | 37.9 | 95/97 | test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 3 | 3.1 |  | 1d7fcce0/1d7fcce0 |
| f2 | ci-neg | 1 | 44.8 | 94/97 | test:pie.test rc=1, test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 4 | 3.1 | True | 1d7fcce0/1d7fcce0 |
| f3 | ci-neg | 1 | 36.1 | 94/97 | test:pie.test rc=1, test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 4 | 3.1 | True | 1d7fcce0/1d7fcce0 |
| f4 | ci-neg | 1 | 37.1 | 94/97 | test:pie.test rc=1, test:issue14.test rc=1, test:examples.test rc=1 | 93/4 | 0 | 1 | 0 | 0 | 4 | 3.1 | True | 1d7fcce0/1d7fcce0 |

- ci-cold: median 61 s (n=3, [60.8, 61, 88.1]) vs GHA 154 s
- ci-warm: median 36.7 s (n=3, [36.6, 36.7, 37.9]) vs GHA 154 s
- ci-neg: median 37.1 s (n=3, [36.1, 37.1, 44.8]) vs GHA 154 s
