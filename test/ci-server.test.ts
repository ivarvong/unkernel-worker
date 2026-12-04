// SPDX-License-Identifier: MIT
// CI server job discovery (src/ci-server/discover.ts) on a synthetic repository: no real repo is assumed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PY_SPLIT } from "../src/ci-server/py-split.ts";
import { plan, parseConfig, expandMatrix, type RepoView } from "../src/ci-server/discover.ts";
import knodeB64 from "../src/knode/knode-bin.gen.ts";

const view = (files: Record<string, string>): RepoView => ({ has: (p) => p in files, text: (p) => files[p] ?? null, list: () => Object.keys(files) });
const WF = `
on: [push]
env: { A: "1" }
jobs:
  unit:
    strategy: { matrix: { node: [20, 22] } }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: "\${{ matrix.node }}" }
      - run: npm ci
      - run: npm test
      - run: npx tsc -p .
  e2e:
    steps:
      - uses: actions/cache@v4
      - run: echo "x=1" >> $GITHUB_OUTPUT
      - run: npm run e2e
`;
const PKG = JSON.stringify({ scripts: { pretest: "node e2e.js", test: "npm run lint && node test/a.test.js && node test/b.test.ts", lint: "node --check src/x.js", e2e: "node e2e.js" } });
const REPO = view({ ".github/workflows/ci.yml": WF, "package.json": PKG, "package-lock.json": "{}", "test/a.test.js": "", "test/b.test.ts": "", "e2e.js": "", "src/x.js": "" });
const cfg = (v: unknown) => { const c = parseConfig(v); assert.notEqual(typeof c, "string"); return c as Exclude<ReturnType<typeof parseConfig>, string>; };

test("matrix expands; npm scripts fan out per && link; node <file> is knode, flags and other tools are guest", () => {
	const p = plan(REPO, null, null, cfg({}));
	assert.deepEqual(p.jobs.map((j) => j.id), ["unit(20)", "unit(22)", "e2e"]);
	const u = p.tasks.filter((t) => t.job === "unit(20)");
	assert.deepEqual(u.map((t) => [t.cmd, t.placement, t.entry]), [
		["node e2e.js", "knode", "e2e.js"], ["node --check src/x.js", "guest", null], ["node test/a.test.js", "knode", "test/a.test.js"], ["node test/b.test.ts", "knode", "test/b.test.ts"], ["npx tsc -p .", "guest", null],
	]);
	assert.deepEqual(p.jobs[0]!.install, [{ cmd: "npm ci", cwd: ".", lockfile: "package-lock.json", pip: null }]);
	assert.equal(p.jobs[0]!.nodeVersion, "20");
	assert.equal(u[0]!.env.A, "1");
});

test("an unsupported step is reported by name and marks its job; nothing is dropped silently", () => {
	const e2e = plan(REPO, null, ["e2e"], cfg({})).jobs[0]!;
	assert.equal(e2e.unsupported.length, 2);
	assert.match(e2e.unsupported[0]!, /actions\/cache/);
	assert.match(e2e.unsupported[1]!, /GITHUB_OUTPUT/);
	assert.deepEqual(e2e.steps.map((s) => s.status), ["unsupported", "unsupported", "tasks"]);
});

test("a config split replaces one leaf by a range of tasks with a shared prepare", () => {
	const p = plan(REPO, null, ["e2e"], cfg({ split: [{ command: "node e2e.js", prepare: "cp e2e.js s.js", run: "S={from} E={to} node s.js", range: [0, 25, 10] }] }));
	assert.deepEqual(p.tasks.map((t) => [t.cmd, t.placement, t.entry, t.prepare]), [
		["S=0 E=10 node s.js", "knode", "e2e.js", "cp e2e.js s.js"], ["S=10 E=20 node s.js", "knode", "e2e.js", "cp e2e.js s.js"], ["S=20 E=25 node s.js", "knode", "e2e.js", "cp e2e.js s.js"],
	]);
	assert.equal(typeof parseConfig({ split: [{ command: "x", run: "y", range: [0, 1e6, 1] }] }), "string");
});

test("matrix include/exclude and bounds", () => {
	assert.deepEqual(expandMatrix({ matrix: { a: [1, 2], b: ["x"], exclude: [{ a: "2" }], include: [{ a: "9", b: "y" }] } }), [{ a: "1", b: "x" }, { a: "9", b: "y" }]);
	assert.equal(typeof expandMatrix({ matrix: { a: Array.from({ length: 9 }, (_, i) => i), b: Array.from({ length: 9 }, (_, i) => i) } }), "string");
	assert.equal(typeof expandMatrix({ matrix: "${{ fromJSON(x) }}" }), "object");
});

test("src/knode/knode-bin.gen.ts is tools/knode/knode (run tools/knode/gen-bin.mjs)", () => {
	assert.equal(knodeB64, readFileSync(new URL("../tools/knode/knode", import.meta.url).pathname).toString("base64"));
});

test("build tasks: a pre<x> hook's links and a build/compile script's links are `produces`; tests and checks are not", () => {
	const wf = "on: [push]\njobs:\n  t:\n    steps:\n      - run: npm ci\n      - run: npm run build\n      - run: npm test\n      - run: npm run check\n";
	const pkg = JSON.stringify({ scripts: { build: "node scripts/build.js", pretest: "rimraf build && tsc -p tsconfig.test.json", test: "mocha", check: "eslint . && prettier --check .", prettier: "x" } });
	const p = plan(view({ ".github/workflows/ci.yml": wf, "package.json": pkg, "package-lock.json": "{}", "scripts/build.js": "" }), null, null, cfg({}));
	assert.deepEqual(p.tasks.map((t) => [t.cmd, t.produces]), [
		["node scripts/build.js", true], ["rimraf build", true], ["tsc -p tsconfig.test.json", true], ["mocha", false], ["eslint .", false], ["prettier --check .", false],
	]);
	// The synthetic repo above has a pretest hook too (its `node e2e.js` link).
	assert.deepEqual(plan(REPO, null, ["unit"], cfg({})).tasks.filter((t) => t.job === "unit(20)").map((t) => t.produces), [true, false, false, false, false]);
});

test("`node <dir>` and `node <x>` (no extension) are knode with node's entry resolution (<x>.js, <x>/index.js)", () => {
	const wf = "on: [push]\njobs:\n  t:\n    steps:\n      - run: node tests\n      - run: node bench\n      - run: node nothere\n";
	const p = plan(view({ ".github/workflows/ci.yml": wf, "tests/index.js": "", "bench.js": "" }), null, null, cfg({}));
	assert.deepEqual(p.tasks.map((t) => [t.placement, t.entry]), [["knode", "tests/index.js"], ["knode", "bench.js"], ["guest", null]]);
});

test("python: setup-python 3.12 jobs run on placement python; `python -m <module>` fans out into pythonShards split tasks; other versions and non-Linux runners are unsupported", () => {
	const wf = `on: [push]
jobs:
  t:
    runs-on: \${{ matrix.os }}
    strategy: { matrix: { py: ["3.11", "3.12"], os: [ubuntu-latest], include: [{ os: windows-latest, py: "3.12" }] } }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: { python-version: "\${{ matrix.py }}" }
      - name: deps
        run: |
          python -m pip install --upgrade pip
          pip install -r req.txt
      - run: python -m tests -v
      - run: npm ci
`;
	const p = plan(view({ ".github/workflows/ci.yml": wf, "tests/__main__.py": "" }), null, null, cfg({ pythonShards: 3 }));
	assert.deepEqual(p.jobs.map((j) => [j.id, j.pythonVersion, j.unsupported.length]), [["t(3.11,ubuntu-latest)", null, 1], ["t(3.12,ubuntu-latest)", "3.12", 0], ["t(windows-latest,3.12)", "3.12", 1]]);
	assert.match(p.jobs[0]!.unsupported[0]!, /python-version 3\.11/);
	assert.match(p.jobs[2]!.unsupported[0]!, /runs-on: windows-latest/);
	const ts = p.tasks.filter((t) => t.job === "t(3.12,ubuntu-latest)");
	assert.deepEqual(ts.map((t) => [t.name, t.placement]), [["deps", "python"], ["python -m tests -v [1/3]", "python"], ["python -m tests -v [2/3]", "python"], ["python -m tests -v [3/3]", "python"], ["npm ci", "python"]]);
	assert.equal(ts[2]!.cmd, "UK_SHARD=1 UK_SHARDS=3 python3 /home/user/.ukpy/uksplit.py -m tests -v");
	// A matrix combination's id selects just it.
	assert.deepEqual(plan(view({ ".github/workflows/ci.yml": wf }), null, ["t(3.12,ubuntu-latest)"], cfg({})).jobs.map((j) => j.id), ["t(3.12,ubuntu-latest)"]);
	assert.equal(typeof parseConfig({ pythonShards: 0 }), "string");
	assert.equal(typeof parseConfig({ pythonShards: 65 }), "string");
});

test("python split shim: shards cover every test exactly once, a failure fails only its shard, and a module without unittest.TestProgram exits 3", { skip: spawnSync("python3", ["-c", "pass"]).status !== 0 ? "no python3" : false }, () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "uksplit-"));
	writeFileSync(join(dir, "uksplit.py"), PY_SPLIT);
	mkdirSync(join(dir, "pkg"));
	writeFileSync(join(dir, "pkg", "__init__.py"), "");
	const cases = Array.from({ length: 7 }, (_, k) => `    def test_${k}(self): self.assertEqual(${k === 5 ? "os.environ.get('BREAK', '0')" : "'0'"}, '0')`).join("\n");
	writeFileSync(join(dir, "pkg", "__main__.py"), `import os, unittest\nclass A(unittest.TestCase):\n${cases}\nclass B(unittest.TestCase):\n    def test_b(self): pass\nif __name__ == '__main__':\n    unittest.main()\n`);
	writeFileSync(join(dir, "plain.py"), "print('no unittest')\n");
	const run = (i: number, n: number, mod: string, env: Record<string, string> = {}) => spawnSync("python3", [join(dir, "uksplit.py"), "-m", mod], { cwd: dir, env: { ...process.env, UK_SHARD: String(i), UK_SHARDS: String(n), ...env }, encoding: "utf8" });
	const shards = [0, 1, 2].map((i) => run(i, 3, "pkg"));
	assert.deepEqual(shards.map((r) => r.status), [0, 0, 0]);
	const ran = shards.map((r) => Number(/Ran (\d+) test/.exec(r.stderr)?.[1]));
	assert.deepEqual(ran, [3, 3, 2]);
	assert.ok(shards.every((r) => /uksplit: shard \d\/3: \d of 8 tests/.test(r.stderr)));
	// test_5 is index 5 of the suite: shard 5 % 3 = 2 fails, the others pass.
	assert.deepEqual([0, 1, 2].map((i) => run(i, 3, "pkg", { BREAK: "1" }).status), [0, 0, 1]);
	assert.equal(run(0, 2, "plain").status, 3);
	rmSync(dir, { recursive: true, force: true });
});

test("python: a step of only `pip install <named requirements>` is the job's host install; -e . stays a task; `python -m pytest` fans out", () => {
	const wf = `
jobs:
  t:
    strategy: { matrix: { py: ["3.12"] } }
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: \${{ matrix.py }}
      - name: deps
        run: |
          python -m pip install --upgrade pip
          pip install pytest "pyyaml>=6"
      - run: pip install -e .
      - run: python -m pytest -q
`;
	const cfg = parseConfig({ pythonShards: 3 });
	assert.ok(typeof cfg !== "string");
	const p = plan(view({ ".github/workflows/ci.yml": wf }), null, null, cfg);
	assert.deepEqual(p.jobs[0]!.install, [{ cmd: "python -m pip install --upgrade pip && pip install pytest \"pyyaml>=6\"", cwd: ".", lockfile: null, pip: ["pytest", "pyyaml>=6"] }]);
	assert.deepEqual(p.tasks.map((t) => t.name), ["pip install -e .", "python -m pytest -q [1/3]", "python -m pytest -q [2/3]", "python -m pytest -q [3/3]"]);
	assert.match(p.tasks[1]!.cmd, /^UK_SHARD=0 UK_SHARDS=3 python3 \/home\/user\/\.ukpy\/uksplit\.py -m pytest -q$/);
});
