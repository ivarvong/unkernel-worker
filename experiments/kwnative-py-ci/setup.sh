#!/bin/bash
# setup.sh VM: provision one 64 MiB shard VM (not timed; analog of the container image): kwrun binfmt, python3.kwlibc.wasm, stdlib, lark
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp; V=$1; P=../2026-12-04-unkernel-kwnative-py
./pr.py run $V setup0-$V "sudo mkdir -p /data/py/bin /data/wasm /data/lark && sudo chown -R user:user /data/py /data/wasm /data/lark && echo ok" >/dev/null || exit 1
./pr.py put $V stage/kwrun /data/wasm/kwrun && ./pr.py put $V stage/install.sh /data/wasm/install.sh && \
./pr.py put $V $P/python3.kwlibc.wasm /data/py/bin/python3 && ./pr.py put $V $P/pylib.tar.gz /data/py/pylib.tar.gz && ./pr.py put $V stage/lark.tgz /data/lark/lark.tgz || exit 1
./pr.py run $V setup1-$V "cd / && tar xzf /data/py/pylib.tar.gz && cd /data/lark && tar xzf /data/lark/lark.tgz && ls /data/lark/lark/tests | wc -l" "sudo sh /data/wasm/install.sh >/dev/null; cd /data/lark/lark && /data/py/bin/python3 -B -c 'import lark, tests; print(lark.__version__)'; echo rc=\$?"
