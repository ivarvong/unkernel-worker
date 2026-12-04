import bz2, sqlite3, json, hashlib, zlib, lzma, _bz2, _sqlite3, _lzma
print("IMP6 ok", sqlite3.sqlite_version, lzma.is_check_supported(lzma.CHECK_SHA256), lzma.is_check_supported(lzma.CHECK_CRC64),
      hashlib.sha256(lzma.compress(zlib.compress(bz2.compress(json.dumps({"ok": 1}).encode())), preset=1)).hexdigest()[:16])
