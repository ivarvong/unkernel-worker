# lzma on kwlibc: real fixture, every container format, raw filter chains, multi-stream, incremental, lzma.open,
# corrupt/truncated input -> LZMAError/EOFError. Presets stay <= 3 (encoder <= ~32 MiB; preset 6 needs ~94 MiB).
import lzma, hashlib, random, os, sys
h = hashlib.sha256()
def rec(k, v): print(f"{k}={v}"); h.update(f"{k}={v}\n".encode())
def sh(b): return f"{len(b)}:{hashlib.sha256(b).hexdigest()[:16]}"
fx = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixture.txt"), "rb").read()
data = fx * 20 + random.Random(1).randbytes(200000)
for p in (0, 1, 3, 1 | lzma.PRESET_EXTREME):
    c = lzma.compress(data, preset=p); rec(f"xz{p}", sh(c)); assert lzma.decompress(c) == data
for chk in (lzma.CHECK_NONE, lzma.CHECK_CRC32, lzma.CHECK_SHA256):
    c = lzma.compress(fx, check=chk, preset=2); rec(f"chk{chk}", sh(c)); assert lzma.decompress(c) == fx
c = lzma.compress(data, format=lzma.FORMAT_ALONE, preset=1); rec("alone", sh(c)); assert lzma.decompress(c) == data
flt = [{"id": lzma.FILTER_DELTA, "dist": 4}, {"id": lzma.FILTER_LZMA2, "dict_size": 1 << 20, "lc": 3, "lp": 0, "pb": 2, "mode": lzma.MODE_NORMAL, "nice_len": 128}]
c = lzma.compress(data, format=lzma.FORMAT_RAW, filters=flt); rec("raw_delta", sh(c))
rec("raw_rt", lzma.decompress(c, format=lzma.FORMAT_RAW, filters=flt) == data)
bcj = [{"id": lzma.FILTER_X86}, {"id": lzma.FILTER_LZMA2, "preset": 1}]
c = lzma.compress(data, filters=bcj); rec("xz_x86bcj", sh(c)); assert lzma.decompress(c) == data
rec("props", lzma._encode_filter_properties(flt[1]).hex())
ms = lzma.compress(b"alpha " * 5000, preset=1) + lzma.compress(fx, preset=1)
rec("multi", lzma.decompress(ms) == b"alpha " * 5000 + fx)
c = lzma.compress(data, preset=3); d = lzma.LZMADecompressor()
got = b"".join(d.decompress(c[i:i + 4096]) for i in range(0, len(c), 4096)); rec("inc", got == data and d.eof and d.check == lzma.CHECK_CRC64)
d = lzma.LZMADecompressor(); part = d.decompress(c, max_length=1000); rec("maxlen", f"{len(part)}:{d.needs_input}")
e = lzma.LZMACompressor(preset=1); s = b"".join(e.compress(data[i:i + 7777]) for i in range(0, len(data), 7777)) + e.flush(); rec("enc_inc", sh(s))
pth = os.path.join(sys.argv[1] if len(sys.argv) > 1 else ".", "t.xz")
with lzma.open(pth, "wt", encoding="utf-8", preset=1) as f: f.write(fx.decode() * 3)
with open(pth, "rb") as f: rec("filebytes", sh(f.read()))
with lzma.open(pth, "rt", encoding="utf-8") as f: rec("file", f.read() == fx.decode() * 3)
os.remove(pth)
def err(b, **kw):
    try: lzma.decompress(bytes(b), **kw); return "noerr"
    except Exception as x: return f"{type(x).__name__}:{x}"
good = lzma.compress(fx, preset=1)
bad = bytearray(good); bad[len(bad) // 2] ^= 0xFF; rec("corrupt_mid", err(bad))
bad = bytearray(good); bad[-20] ^= 0x01; rec("corrupt_tail", err(bad))
rec("bad_magic", err(b"\xfd7zXZ\x01" + good[6:]))
rec("truncated", err(good[:-30]))
rec("garbage", err(random.Random(2).randbytes(4096)))
rec("memlimit", err(lzma.compress(data, preset=3), memlimit=1 << 20))
print("lzma sha", h.hexdigest())
