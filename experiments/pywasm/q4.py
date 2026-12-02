import sys
step = int(sys.argv[1]) if len(sys.argv) > 1 else 8
keep = []; mb = 0
try:
    while True:
        keep.append(bytearray(step << 20)); mb += step
        print("MB", mb, flush=True)
except MemoryError:
    print("MemoryError at", mb + step, "MB; held", mb, flush=True)
