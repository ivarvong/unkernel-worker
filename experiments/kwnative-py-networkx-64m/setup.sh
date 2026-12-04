#!/bin/bash
# setup.sh VM: provision one 64 MiB shard VM (not timed; analog of building the container image): kwrun binfmt, python3.kwlibc.wasm, stdlib, site-packages (pytest+deps+networkx 3.7 wheel)
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp; V=$1; P=${PYW:-../2026-12-04-unkernel-kwnative-py}
./pr.py run $V setup0-$V "sudo mkdir -p /data/py/bin /data/wasm /data/sp /data/shim && sudo chown -R user:user /data/py /data/wasm /data/sp /data/shim && echo ok" >/dev/null || exit 1
./pr.py put $V stage/kwrun /data/wasm/kwrun && ./pr.py put $V stage/install.sh /data/wasm/install.sh && \
./pr.py put $V $P/python3.kwlibc.wasm /data/py/bin/python3 && ./pr.py put $V $P/pylib.tar.gz /data/py/pylib.tar.gz && ./pr.py put $V stage/sp.tgz /data/sp/sp.tgz && ./pr.py put $V shim/_bz2.py /data/shim/_bz2.py || exit 1
./pr.py run $V setup1-$V "cd / && tar xzf /data/py/pylib.tar.gz && cd /data/sp && tar xzf sp.tgz && rm sp.tgz && ls /data/sp/networkx | wc -l" "sudo sh /data/wasm/install.sh >/dev/null; cd /data/sp && PYTHONPATH=/data/shim:/data/sp /data/py/bin/python3 -B -c 'import networkx, pytest; print(networkx.__version__, pytest.__version__)'; echo rc=\$?"
