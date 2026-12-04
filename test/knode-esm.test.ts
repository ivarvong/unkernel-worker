// node --test test/knode-esm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { cjsDynImport, makeEsm, stringExports } from "../src/knode/esm.ts";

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
