// node --test test/overlay.test.ts
// The knode node_modules overlay: a synthetic tar (materialize.ts TarWriter) -> depPacks (in-memory R2) -> manifest ->
// Overlay; every file's bytes read back through its pack range equal the tar's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TarWriter } from "../src/ci-server/materialize.ts";
import { depPacks, type PackBucket } from "../src/ci-server/dep-packs.ts";
import { Overlay, overlayProblem, parseDeps, type DepManifest } from "../src/knode/overlay.ts";

const enc = new TextEncoder();
async function tarOf(f: (w: TarWriter) => Promise<void>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	const ws = new WritableStream<Uint8Array>({ write(c) { parts.push(c.slice()); } });
	const w = ws.getWriter();
	await f(new TarWriter(w));
	await w.close();
	return new Uint8Array(await new Blob(parts).arrayBuffer());
}
function bucket(objs: Map<string, Uint8Array>): PackBucket {
	const body = (b: Uint8Array) => ({ size: b.length, body: new Blob([b]).stream(), text: async () => new TextDecoder().decode(b) });
	return {
		head: (async (k: string) => (objs.has(k) ? { size: objs.get(k)!.length } : null)) as unknown as PackBucket["head"],
		get: (async (k: string) => (objs.has(k) ? body(objs.get(k)!) : null)) as unknown as PackBucket["get"],
		put: (async (k: string, v: Uint8Array | string) => { objs.set(k, typeof v === "string" ? enc.encode(v) : v); return null; }) as unknown as PackBucket["put"],
	};
}
const KEY = "a".repeat(64);
const big = new Uint8Array(1_500_000).map((_, i) => i & 255);

test("depPacks + Overlay: metadata from the manifest, bytes from the pack ranges", async () => {
	const files: Record<string, Uint8Array> = {
		"node_modules/eslint/package.json": enc.encode('{"name":"eslint"}'),
		"node_modules/eslint/bin/eslint.js": enc.encode("#!/usr/bin/env node\nrequire('../lib/cli');\n"),
		"node_modules/eslint/lib/cli.js": enc.encode("module.exports = 1;\n"),
		"node_modules/big/data.bin": big,
		"node_modules/empty/x.js": new Uint8Array(0),
	};
	const huge = new Uint8Array(9 << 20);
	const objs = new Map<string, Uint8Array>();
	objs.set(`deps/${KEY}.tar`, await tarOf(async (w) => {
		for (const d of ["node_modules", "node_modules/.bin", "node_modules/eslint", "node_modules/eslint/bin", "node_modules/eslint/lib", "node_modules/big", "node_modules/empty"]) await w.dir(d);
		for (const [p, b] of Object.entries(files)) await w.file(p, p.endsWith("eslint.js") ? 0o755 : 0o644, b.length, [b]);
		await w.symlink("node_modules/.bin/eslint", "../eslint/bin/eslint.js");
		await w.file("node_modules/big/native", 0o755, huge.length, [huge]);
	}));
	const r = await depPacks(bucket(objs), KEY);
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.ok(r.ok && r.packs >= 2 && r.files === 6 && r.big === 1, JSON.stringify(r));
	const again = await depPacks(bucket(objs), KEY);
	assert.equal(again.ok && again.hit, true);
	const man = JSON.parse(new TextDecoder().decode(objs.get(`checkout/${KEY}/manifest`)!)) as DepManifest;
	const o = new Overlay({ id: KEY, dir: "/home/user/w" }, man);
	for (const [p, b] of Object.entries(files)) {
		const e = o.file(`/home/user/w/${p}`);
		assert.ok(Array.isArray(e), p);
		const [pk, off, len] = e as [string, number, number];
		assert.deepEqual(objs.get(`checkout/${KEY}/${pk}`)!.subarray(off, off + len), b, p);
		assert.equal((o.stat(`/home/user/w/${p}`) as number[])[1], b.length);
	}
	assert.equal(o.covers("/home/user/w/node_modules"), true);
	assert.equal(o.covers("/home/user/w/node_modulesx"), false);
	assert.equal(o.covers("/home/user/w/src/a.js"), false);
	assert.equal((o.stat("/home/user/w/node_modules/eslint/bin/eslint.js") as number[])[0], 0o100755);
	assert.equal(((o.lstat("/home/user/w/node_modules/.bin/eslint") as number[])[0] ?? 0) & 0o170000, 0o120000);
	assert.equal(((o.stat("/home/user/w/node_modules/.bin/eslint") as number[])[0] ?? 0) & 0o170000, 0o100000);
	assert.equal(o.realpath("/home/user/w/node_modules/.bin/eslint"), "/home/user/w/node_modules/eslint/bin/eslint.js");
	assert.deepEqual(o.readdir("/home/user/w/node_modules/eslint"), [["d", "bin"], ["d", "lib"], ["f", "package.json"]]);
	assert.deepEqual(o.readdir("/home/user/w/node_modules/.bin"), [["l", "eslint"]]);
	assert.equal(o.stat("/home/user/w/node_modules/nope/index.js"), "ENOENT");
	assert.equal(o.stat("/home/user/w/node_modules/eslint/package.json/x"), "ENOTDIR");
	assert.equal(o.file("/home/user/w/node_modules/eslint"), "EISDIR");
	assert.equal(o.file("/home/user/w/node_modules/big/native"), "EFBIG");
	assert.equal((o.stat("/home/user/w/node_modules/big/native") as number[])[1], 9 << 20);
});

test("overlayProblem and parseDeps fail closed", () => {
	assert.match(overlayProblem({ files: {}, links: { "node_modules/x": "../../packages/x" } }) ?? "", /leaves node_modules/);
	assert.match(overlayProblem({ files: {}, links: { "node_modules/x": "/abs" } }) ?? "", /leaves node_modules/);
	assert.match(overlayProblem({ files: { "src/a.js": ["p0", 0, 1] } }) ?? "", /outside node_modules/);
	assert.equal(overlayProblem({ files: { "node_modules/a/b.js": ["p0", 0, 1] }, links: { "node_modules/.bin/b": "../a/b.js" } }), null);
	assert.deepEqual(parseDeps(`${KEY}@/home/user/w`), [{ id: KEY, dir: "/home/user/w" }]);
	assert.match(parseDeps("abc@/x") as string, /want/);
	assert.deepEqual(parseDeps(undefined), []);
});
