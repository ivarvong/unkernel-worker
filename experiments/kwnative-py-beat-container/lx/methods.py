import sys, time, unittest, io, json; sys.path.insert(0, ".")
out = {}
for c in sys.argv[1:]:
    for t in unittest.defaultTestLoader.loadTestsFromName(c):
        t0 = time.perf_counter(); unittest.TextTestRunner(stream=io.StringIO()).run(t); out[t.id()] = round(time.perf_counter() - t0, 4)
json.dump(out, open("/o/methods.json", "w"))
