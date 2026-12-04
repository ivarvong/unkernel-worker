// SPDX-License-Identifier: MIT
// The python split shim (discover.ts pythonLeaves, run.ts placement "python"): `UK_SHARD=i UK_SHARDS=n python3 uksplit.py
// -m <module> [args]` runs the module as `python -m` would, but when it hands its suite to unittest.TestProgram
// (unittest.main(), `python -m unittest ...`) only every n-th test from the i-th, in load order, runs. Each shard prints
// "uksplit: shard i/n: k of T tests" so a run can check that its shards covered every test exactly once. Fail closed: a
// module that never reaches TestProgram exits 3 (its own way of running tests cannot be split, so this shard proves nothing).
export const PY_SPLIT = `# uksplit.py (src/ci-server/py-split.ts)
import os, runpy, sys, unittest
i, n = int(os.environ["UK_SHARD"]), int(os.environ["UK_SHARDS"])
if not 0 <= i < n or len(sys.argv) < 3 or sys.argv[1] != "-m":
    sys.exit("uksplit: UK_SHARD=i UK_SHARDS=n uksplit.py -m <module> [args]")
mod, seen = sys.argv[2], []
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
