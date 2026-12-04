# bz2 on kwlibc: real fixture round trip, multi-stream, incremental, file API, corrupt CRC -> OSError. Prints a sha of all results.
import bz2, sqlite3, json, hashlib, zlib, random, os, sys
h = hashlib.sha256(); out = []
def rec(k, v): out.append(f"{k}={v}"); h.update(f"{k}={v}\n".encode())
fx = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixture.txt"), "rb").read()
data = fx * 20 + random.Random(1).randbytes(200000)
for lvl in (1, 9):
    c = bz2.compress(data, lvl); rec(f"c{lvl}", f"{len(c)}:{hashlib.sha256(c).hexdigest()[:16]}")
    assert bz2.decompress(c) == data
a, b = b"alpha " * 5000, fx
ms = bz2.compress(a) + bz2.compress(b)
rec("multi", bz2.decompress(ms) == a + b)
d = bz2.BZ2Decompressor(); got = d.decompress(bz2.compress(data)[:1000]) ; rec("inc_partial", len(got))
c9 = bz2.compress(data, 9); d = bz2.BZ2Decompressor(); got = b"".join(d.decompress(c9[i:i+4096]) for i in range(0, len(c9), 4096))
rec("inc", got == data and d.eof)
p = os.path.join(sys.argv[1] if len(sys.argv) > 1 else ".", "t.bz2")
with bz2.open(p, "wt", encoding="utf-8") as f: f.write(fx.decode() * 3)
with bz2.open(p, "rt", encoding="utf-8") as f: rec("file", f.read() == fx.decode() * 3)
rec("filesz", os.path.getsize(p)); os.remove(p)
bad = bytearray(bz2.compress(fx)); bad[-3] ^= 0xFF  # flip a byte of the combined stream CRC
try: bz2.decompress(bytes(bad)); rec("crc", "no error")
except OSError as e: rec("crc", f"{type(e).__name__}:{e}")
bad = bytearray(bz2.compress(fx)); bad[60] ^= 0x55  # corrupt block data
try: bz2.decompress(bytes(bad)); rec("blk", "no error")
except OSError as e: rec("blk", f"{type(e).__name__}:{e}")
print(" ".join(out)); print("bz2 sha", h.hexdigest())
