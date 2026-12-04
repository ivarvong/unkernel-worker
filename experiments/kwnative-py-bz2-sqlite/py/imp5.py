import bz2, sqlite3, json, hashlib, zlib, _bz2, _sqlite3
print("IMP5 ok", sqlite3.sqlite_version, hashlib.sha256(zlib.compress(bz2.compress(json.dumps({"ok": 1}).encode()))).hexdigest()[:16])
