// node --test test/knode-esm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInThisContext } from "node:vm";
import { cjsDynImport, cjsFactory, esmFactory, makeEsm, stringExports } from "../src/knode/esm.ts";

test("cjsDynImport: a CommonJS dynamic import() goes through knode (eslint's config loader)", () => {
	const src = 'const x = require("x");\nasync function f(u) { await jiti.import(u); /* import(c) */ return import(u.href + "?mtime=1"); }';
	assert.equal(cjsDynImport(src), 'const x = require("x");\nasync function f(u) { await jiti.import(u); /* import(c) */ return __knode_cimp(u.href + "?mtime=1"); }');
	assert.equal(cjsDynImport("module.exports = 1;"), "module.exports = 1;");
});

test('stringExports: an ES2022 string export name is a computed member (sucrase emits exports."x")', () => {
	assert.equal(stringExports('exports.default = index; exports."module.exports" = index;'), 'exports.default = index; exports["module.exports"] = index;');
	assert.equal(stringExports("exports.a = 1;"), "exports.a = 1;");
});

test('link: import("file:///…/x.js?mtime=123") resolves to the file (query and hash dropped)', async () => {
	const files: Record<string, string> = { "/w/eslint.config.js": "export default [];\n", "/w/package.json": '{"type":"module"}' };
	const esm = makeEsm({
		fsv: { read: {}, stat: {} }, batch: async () => {}, statKey: () => "",
		statKind: async (p) => (p in files ? 0o100000 : p === "/w" || p === "/" ? 0o040000 : 0),
		readText: async (p) => files[p] ?? null,
	});
	assert.equal(await esm.link("file:///w/eslint.config.js?mtime=1796325831742", "/w/node_modules/eslint/lib/config/config-loader.js"), "w/eslint.config.js");
	assert.equal(await esm.link("file:///w/eslint.config.js#h", "/w/a.js"), "w/eslint.config.js");
	assert.deepEqual(esm.unresolved, []);
});

// The factories as rt.js calls them: 16 arguments, CommonJS `run` and ESM `evalEsm` orders.
const mk = (src: string) => runInThisContext(`(${src})`) as (...a: unknown[]) => unknown;
const glob = ["proc", "con", "Buf", 1, 2, 3, 4, 5, 6, "glob"];
test("cjsFactory: a module may declare its own Buffer/global/process (globals in node), and still sees knode's otherwise", () => {
	// long.js scripts/build.js has `var Buffer`; yargs-parser's test toolchain has `const global`. Before: SyntaxError at load.
	const body = 'const Buffer = "mine"; const global = "g"; let process = 1; module.exports = { b: Buffer, g: global, p: process, r: typeof require, f: __filename };';
	const f = mk(cjsFactory(body));
	const module = { exports: {} as Record<string, unknown> };
	f.call(module.exports, module.exports, () => 0, module, "/a.js", "/", ...glob, null);
	assert.deepEqual(module.exports, { b: "mine", g: "g", p: 1, r: "function", f: "/a.js" });
	const m2 = { exports: {} as Record<string, unknown> };
	mk(cjsFactory('"use strict"; var Buffer = Buffer || 0; module.exports = [Buffer, global, this === exports];'))
		.call(m2.exports, m2.exports, () => 0, m2, "/b.js", "/", ...glob, null);
	// As in node: the hoisted `var Buffer` shadows the global, so `Buffer || 0` is 0.
	assert.deepEqual(m2.exports, [0, "glob", true]);
	// node binds require in the module scope too, so `const require` is still the SyntaxError node gives.
	assert.throws(() => mk(cjsFactory("const require = 1;")), SyntaxError);
	// A print (-p) body returns its value through both functions.
	assert.equal(mk(cjsFactory("return (1 + 1\n);"))(), 2);
});

test("esmFactory: an ES module may declare require/global/Buffer/module (eslint's `const require = createRequire(…)`)", async () => {
	const body = 'const require = "own"; const global = 2; const Buffer = 3; const module = 4; exports.v = [require, global, Buffer, module, typeof process];';
	const ex: Record<string, unknown> = {};
	await mk(esmFactory(body)).call(undefined, ex, () => 0, () => 0, {}, { exports: ex }, ...glob, () => 0);
	assert.deepEqual(ex.v, ["own", 2, 3, 4, "string"]);
	const ex2: Record<string, unknown> = {};
	await mk(esmFactory("exports.v = [typeof require, global, await Promise.resolve(7)];")).call(undefined, ex2, () => 0, () => 0, {}, { exports: ex2 }, ...glob, () => 0);
	assert.deepEqual(ex2.v, ["function", "glob", 7]);
});
