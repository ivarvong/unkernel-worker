import json, hashlib, zlib, math, struct, sys
print(hashlib.sha256(json.dumps({"ok":1}).encode()).hexdigest())
d = zlib.compress(b"unkernel" * 1000, 9)
print(len(d), zlib.crc32(zlib.decompress(d)), hashlib.md5(d).hexdigest()[:12], math.factorial(30), struct.pack("<Qd", 2**63-1, math.pi).hex())
print(sys.version.split()[0], sys.platform, sys.maxsize)
