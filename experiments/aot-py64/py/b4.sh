#!/bin/bash
# b4.sh ELFPATH OUTDIR : translate (aot4, env MASK/MEMPAGES/INLEA/SEM/HOTREC/HOTSET) + wasm-opt
cd "$(dirname "$0")"; export TMPDIR=$PWD/tmp PYTHONPATH=py:.; n=$(echo $1 | tr / _); mkdir -p $2
python3 aot4.py root/$1 out/$n.$$.wat A > out/$n.log && wasm-opt --enable-exception-handling --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals --enable-simd --enable-relaxed-simd --enable-tail-call ${OPT:--O1} out/$n.$$.wat -o $2/$n.wasm; rc=$?; rm -f out/$n.$$.wat; cut -c1-200 out/$n.log; exit $rc
