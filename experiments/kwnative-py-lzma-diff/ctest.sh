cd /t/py; for t in imp6 lzt bz2t sqt; do python3 -B $t.py /w; echo rc=$?; done
python3 -B cpu.py | tail -1; echo rc=$?; python3 -B imports.py; echo rc=$?
sh /t/diff/dtest.sh diff patch /t/trees.tar /w/d; echo rc=$?
