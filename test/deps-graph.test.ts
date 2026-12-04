// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { importGraph } from "../src/ci-server/deps-graph.ts";

const repo = (fs: Record<string, string>) => [(p: string) => p in fs, (p: string) => fs[p] ?? null] as const;

test("import graph: transitive relative imports (.js spelled for .ts, index, json), builtins are not external", () => {
	const [has, text] = repo({
		"test/a.test.ts": "import { b } from '../src/b.js';\nimport assert from 'node:assert';\n// import '../src/dead.ts'\nexport * from './c';",
		"test/c.ts": "const d = require('../src/d/index.ts'); import cfg from '../cfg.json';",
		"src/b.ts": "export const b = 1; import type { X } from './types.ts';",
		"src/types.ts": "export type X = 1;",
		"src/d/index.ts": "export {}",
		"src/dead.ts": "export {}",
		"cfg.json": "{}",
		"test/other.test.ts": "import '../src/dead.ts';",
	});
	const g = importGraph("test/a.test.ts", has, text);
	assert.deepEqual(g.files, ["cfg.json", "src/b.ts", "src/d/index.ts", "src/types.ts", "test/a.test.ts", "test/c.ts"]);
	assert.equal(g.external, false);
	assert.equal(g.exact, true);
});

test("import graph: a bare package is external; fs, non-literal import() and unresolved paths make it inexact", () => {
	const [has, text] = repo({ "a.ts": "import x from 'robust-predicates';", "b.ts": "import { readFileSync } from 'node:fs';", "c.ts": "await import(name);", "d.ts": "import './missing.ts';", "e.ts": "import 'fs/promises'" });
	assert.deepEqual([importGraph("a.ts", has, text).external, importGraph("a.ts", has, text).exact], [true, true]);
	for (const f of ["b.ts", "c.ts", "d.ts", "e.ts"]) assert.equal(importGraph(f, has, text).exact, false, f);
	assert.match(importGraph("b.ts", has, text).why ?? "", /node:fs/);
	assert.deepEqual(["b.ts", "c.ts", "d.ts", "e.ts"].map((f) => importGraph(f, has, text).closed), [true, false, false, true]);
});

test("import graph: one EdgeCache across entries gives the same graphs and scans each file once", () => {
	const fs: Record<string, string> = {
		"t1.ts": "import './lib/a.ts'; import 'pkg';", "t2.ts": "import './lib/a.ts'; import './lib/b.ts';", "t3.ts": "await import(x); import './lib/gone.ts';",
		"lib/a.ts": "import './b.ts'; import 'node:fs';", "lib/b.ts": "export const b = require('./c.js');", "lib/c.ts": "export {}",
	};
	const [has, text] = repo(fs);
	const reads = new Map<string, number>();
	const counted = (p: string) => { reads.set(p, (reads.get(p) ?? 0) + 1); return text(p); };
	const cache = new Map();
	const shared = ["t1.ts", "t2.ts", "t3.ts"].map((e) => importGraph(e, has, counted, cache));
	assert.deepEqual(shared, ["t1.ts", "t2.ts", "t3.ts"].map((e) => importGraph(e, has, text)));
	assert.deepEqual([...reads.values()].every((n) => n === 1), true);
	assert.deepEqual(shared.map((g) => [g.external, g.exact, g.closed]), [[true, false, true], [false, false, true], [false, false, false]]);
});
