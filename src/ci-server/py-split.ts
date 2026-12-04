// SPDX-License-Identifier: MIT
// The python split shim (discover.ts pythonLeaves, run.ts placement "python"): `UK_SHARD=i UK_SHARDS=n python3 uksplit.py
// -m <module> [args]` runs the module as `python -m` would, but when it hands its suite to unittest.TestProgram
// (unittest.main(), `python -m unittest ...`) only every n-th test from the i-th, in load order, runs. Each shard prints
// "uksplit: shard i/n: k of T tests" so a run can check that its shards covered every test exactly once. Fail closed: a
// module that never reaches TestProgram exits 3 (its own way of running tests cannot be split, so this shard proves nothing).
// `-m pytest` is split the same way at collection: a plugin keeps every n-th collected item (the rest are reported as
// deselected) and prints the same line; a shard left with no item exits 0 when the whole collection was not empty.
export const PY_SPLIT = `# uksplit.py (src/ci-server/py-split.ts)
import os, runpy, sys, unittest
i, n = int(os.environ["UK_SHARD"]), int(os.environ["UK_SHARDS"])
if not 0 <= i < n or len(sys.argv) < 3 or sys.argv[1] != "-m":
    sys.exit("uksplit: UK_SHARD=i UK_SHARDS=n uksplit.py -m <module> [args]")
mod, seen = sys.argv[2], []
if mod == "pytest":
    import pytest
    class UkSplit:
        @pytest.hookimpl(trylast=True)
        def pytest_collection_modifyitems(self, session, config, items):
            mine = [t for k, t in enumerate(items) if k % n == i]
            rest = [t for k, t in enumerate(items) if k % n != i]
            seen.append(len(items))
            print(f"uksplit: shard {i}/{n}: {len(mine)} of {len(items)} tests", file=sys.stderr, flush=True)
            if rest: config.hook.pytest_deselected(items=rest)
            items[:] = mine
    sys.path.insert(0, os.getcwd())
    rc = int(pytest.main(sys.argv[3:], plugins=[UkSplit()]))
    if not seen:
        print("uksplit: pytest never collected; its tests cannot be split", file=sys.stderr)
        sys.exit(3)
    sys.exit(0 if rc == 5 and seen[0] > 0 else rc)
def flat(s):
    for t in s:
        if isinstance(t, unittest.TestSuite): yield from flat(t)
        else: yield t
run = unittest.TestProgram.runTests
def runTests(self):
    ts = list(flat(self.test))
    mine = [t for k, t in enumerate(ts) if k % n == i]
    seen.append(len(ts))
    print(f"uksplit: shard {i}/{n}: {len(mine)} of {len(ts)} tests", file=sys.stderr, flush=True)
    self.test = unittest.TestSuite(mine)
    return run(self)
unittest.TestProgram.runTests = runTests
sys.argv = [mod] + sys.argv[3:]
sys.path[0] = os.getcwd()
code = 0
try:
    runpy.run_module(mod, run_name="__main__", alter_sys=True)
except SystemExit as e:
    code = e.code
if not seen:
    print(f"uksplit: {mod} never ran unittest.TestProgram; its tests cannot be split", file=sys.stderr)
    sys.exit(3)
sys.exit(code)
`;
