// SPDX-License-Identifier: MIT
// CI server job discovery (src/ci-server/discover.ts) on a synthetic repository: no real repo is assumed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
	assert.deepEqual(p.jobs[0]!.install, [{ cmd: "npm ci", cwd: ".", lockfile: "package-lock.json" }]);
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
