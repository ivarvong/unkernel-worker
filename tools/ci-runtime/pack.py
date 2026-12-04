#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# pack.py PYTHON3_WASM PYLIB_TGZ KWRUN INSTALL_SH OUT_DIR: the CI server's python runtime pack (src/ci-server/run.ts,
# placement "python"). One uncompressed, deterministic tar, extracted at / in the guest:
#   data/wasm/kwrun, data/wasm/install.sh   the wasm-native launcher and its binfmt registration (src/native-wasi.ts)
#   data/py/bin/python3                     CPython on kwlibc; its sha256 must be a bundled native slot's kwsha
#   data/py/lib/python3.12/...              the stdlib (pylib.tar.gz members, as they are)
# Writes OUT_DIR/<sha256>.tar and OUT_DIR/python3.json ({"depKey", "python3", "files", "bytes"}). Upload both:
#   deps/<sha256>.tar (served by DepCache at the gateway's /ukdeps/<key>) and ci/runtime/python3.json (read by CIRun).
import hashlib, io, json, os, sys, tarfile

py, pylib, kwrun, inst, out = sys.argv[1:6]
sha = lambda b: hashlib.sha256(b).hexdigest()
buf = io.BytesIO()
n = 0
with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as t:
    def add(name, data=None, mode=0o644, kind=tarfile.REGTYPE, link=""):
        global n
        ti = tarfile.TarInfo(name); ti.mtime = 0; ti.uid = ti.gid = 0; ti.uname = ti.gname = ""; ti.mode = mode; ti.type = kind; ti.linkname = link
        if data is not None: ti.size = len(data)
        t.addfile(ti, io.BytesIO(data) if data is not None else None); n += 1
    for d in ["data/", "data/wasm/", "data/py/", "data/py/bin/"]: add(d, mode=0o755, kind=tarfile.DIRTYPE)
    add("data/wasm/kwrun", open(kwrun, "rb").read(), 0o755)
    add("data/wasm/install.sh", open(inst, "rb").read(), 0o755)
    pyb = open(py, "rb").read()
    add("data/py/bin/python3", pyb, 0o755)
    with tarfile.open(pylib, "r:gz") as src:
        for m in sorted(src.getmembers(), key=lambda m: m.name):
            name = m.name.lstrip("./")
            if name.rstrip("/") in ("data", "data/py", "data/py/bin", "data/wasm") or name == "data/py/bin/python3": continue
            if m.isdir(): add(name.rstrip("/") + "/", mode=0o755, kind=tarfile.DIRTYPE)
            elif m.issym(): add(name, mode=0o777, kind=tarfile.SYMTYPE, link=m.linkname)
            elif m.isfile(): add(name, src.extractfile(m).read(), m.mode & 0o777 or 0o644)
b = buf.getvalue()
key = sha(b)
os.makedirs(out, exist_ok=True)
open(os.path.join(out, f"{key}.tar"), "wb").write(b)
meta = {"depKey": key, "python3": sha(pyb), "files": n, "bytes": len(b)}
open(os.path.join(out, "python3.json"), "w").write(json.dumps(meta))
print(json.dumps(meta))
