#!/bin/bash
# Stage the 3.12.16 stdlib for the guest prefix /data/py: Lib minus tests/GUI/ensurepip, plus the cross build's
# _sysconfigdata, byte-compiled by the same-version native python (pyc magic 3531 = target's), into pylib.tar.gz.
set -euo pipefail
P=/w/kw/py; S=$P/Python-3.12.16
cd $P/kw && make -s pybuilddir.txt >/dev/null && B=$P/kw/$(cat pybuilddir.txt)
rm -rf $P/stage && D=$P/stage/data/py/lib/python3.12 && mkdir -p $D/lib-dynload $P/stage/data/py/bin
tar -C $S/Lib --exclude=test --exclude=idlelib --exclude=tkinter --exclude=turtledemo --exclude=ensurepip --exclude=lib2to3 \
  --exclude=__pycache__ --exclude=turtle.py -cf - . | tar -C $D -xf -
cp $B/_sysconfigdata_*.py $D/
$P/native/python -m compileall -q -j8 -o 0 $D >/dev/null || true
find $D -name '*.pyc' | wc -l
tar -C $P/stage -czf $P/pylib.tar.gz data; ls -l $P/pylib.tar.gz; sha256sum $P/pylib.tar.gz; du -sh $D
