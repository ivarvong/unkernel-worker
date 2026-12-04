# sourced: same commands in prod guest (PY=/data/py/bin/python3, D=/data/py/w) and Linux container (PY=python3, D=/lx/py)
C_smoke="$PY -c 'import json, hashlib; print(hashlib.sha256(json.dumps({\"ok\":1}).encode()).hexdigest())'"
C_cpu="$PY $D/cpu.py | sed 's/.*sum=/sum=/'"
C_imports="$PY $D/imports.py"
C_pass="$PY -c pass"
