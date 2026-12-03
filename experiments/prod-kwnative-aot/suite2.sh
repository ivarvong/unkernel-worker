#!/bin/bash
# suite2.sh: git.wasm index-pack clones in prod (64 MiB guest), interleaved, n=3; then the 64 MiB refusal check
cd "$(dirname "$0")"
for r in 1 2 3; do
  for repo in commander.js:tj/commander.js express:expressjs/express; do n=${repo%%:*}; u=https://github.com/${repo#*:}
    ./pr.py run kwn64 s2-W-$n-$r "sh ~/cl.sh W $u W$n$r"
    ./pr.py run kwn64 s2-stock-$n-$r "sh ~/cl.sh stock $u S$n$r"
  done
done
./pr.py run kwn64 s2-refuse "cd ~ && rm -rf rf && KWMEM=56 GIT_EXEC_PATH=/home/user/wx git clone -q https://github.com/tj/commander.js rf; echo rc=\$?; ls rf | head -2"
