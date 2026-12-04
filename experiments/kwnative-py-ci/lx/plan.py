# plan.py: load lark's official suite (tests/__main__.py) exactly as `python -m tests` does, time each TestCase class, emit JSON
import importlib, json, sys, time, unittest, io; sys.path.insert(0, ".")
sys.argv = ["tests"]
mod = importlib.import_module("tests.__main__")
suite = unittest.defaultTestLoader.loadTestsFromModule(mod)
def flat(s):
    for t in s:
        yield from (flat(t) if isinstance(t, unittest.TestSuite) else [t])
groups = {}
for t in flat(suite):
    c = type(t); m = sys.modules[c.__module__]; gn = [k for k, v in vars(m).items() if v is c]
    cid = c.__module__ + "." + (gn[0] if gn else "?" + c.__qualname__)
    groups.setdefault(cid, []).append(t)
out = []
for cid, ts in groups.items():
    r = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0)
    t0 = time.perf_counter(); res = r.run(unittest.TestSuite(ts)); dt = time.perf_counter() - t0
    out.append({"cls": cid, "n": len(ts), "s": round(dt, 4), "ok": res.wasSuccessful()})
json.dump(out, open(sys.argv_out if False else "/o/plan-classes.json", "w"))
