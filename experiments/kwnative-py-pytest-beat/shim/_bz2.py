"""Pure-Python stand-in for CPython's _bz2 (decompression only).

python3.kwlibc.wasm is built without libbz2. networkx imports bz2 at import time and 3 flow
test files read *.gpickle.bz2 fixtures. This module implements BZ2Decompressor with the same
API contract that bz2.BZ2File / _compression.DecompressReader rely on (decompress(data,
max_length), eof, unused_data, needs_input). BZ2Compressor raises: no test compresses.
"""

__all__ = ["BZ2Compressor", "BZ2Decompressor"]


class BZ2Compressor:
    def __init__(self, *a, **k):
        raise OSError("_bz2 shim: compression not supported")


class _Short(Exception):
    pass


class _Bits:
    __slots__ = ("d", "p", "n", "acc", "k")

    def __init__(self, d):
        self.d, self.p, self.n, self.acc, self.k = d, 0, len(d), 0, 0

    def get(self, w):
        while self.k < w:
            if self.p >= self.n:
                raise _Short()
            self.acc = (self.acc << 8) | self.d[self.p]
            self.p += 1
            self.k += 8
        self.k -= w
        v = (self.acc >> self.k) & ((1 << w) - 1)
        self.acc &= (1 << self.k) - 1
        return v

    def byte_pos(self):  # bytes fully consumed (rest of the current byte is padding)
        return self.p


def _crc_table():
    t = []
    for i in range(256):
        c = i << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if c & 0x80000000 else (c << 1) & 0xFFFFFFFF
        t.append(c)
    return t


_CRC = _crc_table()


def _block(b, out):
    crc = b.get(32)
    if b.get(1):
        raise OSError("_bz2 shim: randomised blocks not supported")
    orig = b.get(24)
    used16 = b.get(16)
    seq = []
    for i in range(16):
        if used16 & (0x8000 >> i):
            m = b.get(16)
            for j in range(16):
                if m & (0x8000 >> j):
                    seq.append(i * 16 + j)
    if not seq:
        raise OSError("Invalid data stream")
    alpha = len(seq) + 2
    ngroups = b.get(3)
    nsel = b.get(15)
    mtfg = list(range(ngroups))
    sels = []
    for _ in range(nsel):
        j = 0
        while b.get(1):
            j += 1
        v = mtfg.pop(j)
        mtfg.insert(0, v)
        sels.append(v)
    tables = []
    for _ in range(ngroups):
        lens = []
        cur = b.get(5)
        for _ in range(alpha):
            while b.get(1):
                cur += -1 if b.get(1) else 1
            lens.append(cur)
        # canonical Huffman: dict keyed by (length, code)
        code = 0
        dec = {}
        minl, maxl = min(lens), max(lens)
        for ln in range(minl, maxl + 1):
            for s in range(alpha):
                if lens[s] == ln:
                    dec[(ln, code)] = s
                    code += 1
            code <<= 1
        tables.append((dec, minl, maxl))
    eob = alpha - 1
    mtf = list(seq)
    tt = []
    gi = -1
    left = 0
    run = 0
    rbit = 1
    get = b.get
    while True:
        if left == 0:
            gi += 1
            dec, minl, maxl = tables[sels[gi]]
            left = 50
        left -= 1
        ln = minl
        c = get(minl)
        s = dec.get((ln, c))
        while s is None:
            ln += 1
            if ln > maxl:
                raise OSError("Invalid data stream")
            c = (c << 1) | get(1)
            s = dec.get((ln, c))
        if s <= 1:
            run += rbit << s
            rbit <<= 1
            continue
        if run:
            tt.extend([mtf[0]] * run)
            run = 0
            rbit = 1
        if s == eob:
            break
        v = mtf.pop(s - 1)
        mtf.insert(0, v)
        tt.append(v)
    n = len(tt)
    if orig >= n:
        raise OSError("Invalid data stream")
    # inverse BWT
    cnt = [0] * 256
    for v in tt:
        cnt[v] += 1
    base = [0] * 256
    s = 0
    for i in range(256):
        base[i] = s
        s += cnt[i]
    nxt = [0] * n
    for i, v in enumerate(tt):
        nxt[base[v]] = i
        base[v] += 1
    p = nxt[orig]
    res = bytearray()
    ap = res.append
    last = -1
    rep = 0
    for _ in range(n):
        v = tt[p]
        p = nxt[p]
        if rep == 4:
            res.extend(bytes([last]) * v)
            rep = 0
            last = -1
            continue
        ap(v)
        if v == last:
            rep += 1
        else:
            last = v
            rep = 1
    c = 0xFFFFFFFF
    for v in res:
        c = ((c << 8) & 0xFFFFFFFF) ^ _CRC[(c >> 24) ^ v]
    if (~c & 0xFFFFFFFF) != crc:
        raise OSError("Invalid data stream")
    out += res
    return crc


def _stream(d):
    """Parse one complete bzip2 stream from d. Returns (output, bytes consumed) or raises _Short."""
    if len(d) < 4:
        raise _Short()
    if d[:3] != b"BZh" or not (0x31 <= d[3] <= 0x39):
        raise OSError("Invalid data stream")
    b = _Bits(d)
    b.p = 4
    out = bytearray()
    comb = 0
    while True:
        m = b.get(48)
        if m == 0x314159265359:
            comb = (((comb << 1) | (comb >> 31)) & 0xFFFFFFFF) ^ _block(b, out)
        elif m == 0x177245385090:
            if b.get(32) != comb:
                raise OSError("Invalid data stream")
            return bytes(out), b.byte_pos()
        else:
            raise OSError("Invalid data stream")


class BZ2Decompressor:
    def __init__(self):
        self._in = b""
        self._pending = b""
        self._done = False
        self.unused_data = b""
        self.eof = False
        self.needs_input = True

    def decompress(self, data, max_length=-1):
        if self.eof:
            raise EOFError("End of stream already reached")
        if not self._done:
            self._in += bytes(data)
            try:
                o, used = _stream(self._in)
            except _Short:
                self.needs_input = True
                return b""
            self._done = True
            self.unused_data = self._in[used:]
            self._in = b""
            self._pending = o
        if max_length is None or max_length < 0:
            r, self._pending = self._pending, b""
        else:
            r, self._pending = self._pending[:max_length], self._pending[max_length:]
        self.needs_input = False
        if not self._pending:
            self.eof = True
        return r
