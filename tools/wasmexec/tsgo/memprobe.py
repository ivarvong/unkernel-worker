# SPDX-License-Identifier: MIT
# memprobe.py OUT PAD_MB CALLED TARGET_MIB HOLD [DATA_MB]: a WASI module that measures what a loaded isolate's memory limit counts.
# It optionally calls PAD_MB of generated function bodies once (CALLED=1 forces lazy compilation, so the code is
# resident), grows linear memory in 1 MiB steps (memory.fill touches each step) to TARGET_MIB - 1 MiB (2 pages + whole steps), then holds it for HOLD
# iterations of ~20 ms of compute plus one 64 KiB stdout write (a host round trip): HOLD=750 is ~20 s on Workers.
# DATA_MB (default 0) adds a passive data segment of that many MB that is never used (memory.init is never run): module
# bytes with no compiled code, to separate the cost of the module's bytes from that of its compiled code.
# Exit 0: held. Exit k>0: memory.grow failed at (k+128) MiB. Killed: the host reports the isolate's memory error.
#   python3 memprobe.py p.wasm 48 1 246 750 && kwrun p.wasm
import sys
out, pad_mb, called = sys.argv[1], float(sys.argv[2]), sys.argv[3] == "1"
target = int(sys.argv[4]); hold = int(sys.argv[5]); data_mb = float(sys.argv[6]) if len(sys.argv) > 6 else 0; step = 16; maxs = (target * 16 - 2) // 16

def uleb(n):
    b = bytearray()
    while True:
        x = n & 0x7f; n >>= 7
        if n: b.append(x | 0x80)
        else: b.append(x); return bytes(b)
def sleb(n):
    b = bytearray()
    while True:
        x = n & 0x7f; n >>= 7
        if (n == 0 and not x & 0x40) or (n == -1 and x & 0x40): b.append(x); return bytes(b)
        b.append(x | 0x80)
def vec(items): return uleb(len(items)) + b"".join(items)
def name(s): return uleb(len(s)) + s.encode()
def sec(i, body): return bytes([i]) + uleb(len(body)) + body
I32 = 0x7f
types = [bytes([0x60]) + vec([bytes([I32])]*4) + vec([bytes([I32])]),  # 0 fd_write
         bytes([0x60]) + vec([bytes([I32])]) + vec([]),                  # 1 proc_exit
         bytes([0x60]) + vec([]) + vec([]),                              # 2 _start
         bytes([0x60]) + vec([bytes([I32])]) + vec([bytes([I32])])]      # 3 pad
imports = [name("wasi_snapshot_preview1") + name("fd_write") + b"\x00" + uleb(0),
           name("wasi_snapshot_preview1") + name("proc_exit") + b"\x00" + uleb(1)]
R = 400  # ops per pad body (~ 9 B each)
one = bytearray()
for k in range(R):
    one += b"\x20\x00\x41" + sleb(k * 7919 % 100000) + (b"\x6a" if k % 3 else b"\x6c") + b"\x21\x00"
one += b"\x20\x00\x0b"
pbody = vec([]) + bytes(one); pbody = uleb(len(pbody)) + pbody
npad = int(pad_mb * 1e6 / len(pbody))
FD_WRITE, PROC_EXIT, START = 0, 1, 2
# _start: locals i
c = bytearray()
if called:
    for j in range(npad):  # call pad_j(j); drop
        c += b"\x41" + sleb(j) + b"\x10" + uleb(3 + j) + b"\x1a"
# fill buffer [16, 16+65536) with 'x', newline at the end; iovec at 0: {16, 65536}
c += b"\x41" + sleb(16) + b"\x41" + sleb(0x78) + b"\x41" + sleb(65536) + b"\xfc\x0b\x00"
c += b"\x41" + sleb(16 + 65535) + b"\x41" + sleb(10) + b"\x3a\x00\x00"
c += b"\x41\x00\x41" + sleb(16) + b"\x36\x02\x00" + b"\x41\x04\x41" + sleb(65536) + b"\x36\x02\x04"
c += b"\x03\x40"  # loop
c += b"\x41" + sleb(step) + b"\x40\x00" + b"\x22\x01"  # memory.grow -> local.tee 1 (old pages)
c += b"\x41\x7f\x46\x04\x40" + b"\x3f\x00\x41\x04\x76\x41" + sleb(128) + b"\x6b\x10" + uleb(PROC_EXIT) + b"\x0b"  # if == -1: proc_exit(3)
# memory.fill(old*65536, 1, step*65536)
c += b"\x20\x01\x41\x10\x74" + b"\x41\x01" + b"\x41" + sleb(step * 65536) + b"\xfc\x0b\x00"
# fd_write(1, 0, 1, 65600) drop
# i++ ; br_if loop (i < maxs)
c += b"\x20\x00\x41\x01\x6a\x22\x00\x41" + sleb(maxs) + b"\x48\x0d\x00"
c += b"\x0b"
# hold: i=0; loop { j=0; loop { j++; br_if j<20M } ; fd_write(1,...); i++; br_if i<hold }
c += b"\x41\x00\x21\x00\x03\x40" + b"\x41\x00\x21\x01\x03\x40\x20\x01\x41\x01\x6a\x22\x01\x41" + sleb(20000000) + b"\x48\x0d\x00\x0b"
c += b"\x41\x01\x41\x00\x41\x01\x41" + sleb(65600) + b"\x10" + uleb(FD_WRITE) + b"\x1a"
c += b"\x20\x00\x41\x01\x6a\x22\x00\x41" + sleb(hold) + b"\x48\x0d\x00\x0b"
c += b"\x41\x00\x10" + uleb(PROC_EXIT) + b"\x0b"
sbody = vec([uleb(2) + bytes([I32])]) + bytes(c); sbody = uleb(len(sbody)) + sbody
funcs = [uleb(2)] + [uleb(3)] * npad
mod = b"\x00asm\x01\x00\x00\x00"
mod += sec(1, vec(types)) + sec(2, vec(imports)) + sec(3, vec(funcs))
mod += sec(5, vec([b"\x00" + uleb(2)]))
mod += sec(7, vec([name("memory") + b"\x02" + uleb(0), name("_start") + b"\x00" + uleb(START)]))
if data_mb: mod += sec(12, uleb(1))  # data count, required before the code section when a data segment exists
mod += sec(10, uleb(1 + npad) + sbody + pbody * npad)
if data_mb:
    blob = bytes(range(256)) * (int(data_mb * 1e6) // 256)
    mod += sec(11, vec([b"\x01" + uleb(len(blob)) + blob]))
open(out, "wb").write(mod)
print(out, len(mod), "bytes", npad, "pad funcs", "data MB", data_mb, "called" if called else "uncalled", "target MiB", target, "hold", hold)
