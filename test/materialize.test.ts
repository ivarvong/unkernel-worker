// node --test test/materialize.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkList, materialize, plan, parseLockfile, readTar, TarWriter, verifyIntegrity, type Platform } from "../src/ci-server/materialize.ts";

const LINUX_ARM64: Platform = { os: "linux", cpu: "arm64", libc: "glibc" };
const enc = new TextEncoder();

const collect = async (s: ReadableStream<Uint8Array>): Promise<Uint8Array> => new Uint8Array(await new Response(s).arrayBuffer());

// Build an npm-style .tgz ("package/..." entries) with the module's own writer, gzip it, return bytes + sha512 SRI.
const tgz = async (files: Record<string, { body: string; mode?: number }>): Promise<{ bytes: Uint8Array; integrity: string }> => {
	const ts = new TransformStream<Uint8Array, Uint8Array>();
	const tw = ts.writable.getWriter();
	const w = new TarWriter(tw);
	const done = collect(ts.readable.pipeThrough(new CompressionStream("gzip")));
	for (const [p, f] of Object.entries(files)) {
		const b = enc.encode(f.body);
		await w.file(`package/${p}`, f.mode ?? 0o644, b.length, [b]);
	}
	await w.end();
	await tw.close();
	const bytes = await done;
	const d = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
	return { bytes, integrity: `sha512-${btoa(String.fromCharCode(...d))}` };
};

type Out = { path: string; type: string; mode: number; body: string; link: string };
const untar = async (bytes: Uint8Array): Promise<Out[]> => {
	const out: Out[] = [];
	await readTar(new Response(bytes).body ?? new ReadableStream(), async (e, body) => {
		let s = "";
		for await (const c of body) s += new TextDecoder().decode(c);
		out.push({ path: e.path, type: e.type, mode: e.mode, body: s, link: e.linkpath });
	});
	return out;
};

const fixture = async () => {
	const a = await tgz({ "package.json": { body: '{"name":"a","scripts":{"postinstall":"node x.js"}}' }, "cli.js": { body: "#!/usr/bin/env node\n" }, ".gitignore": { body: "x" } });
	const b = await tgz({ "package.json": { body: '{"name":"b"}' }, "binding.gyp": { body: "{}" }, [`${"deep/".repeat(30)}f.txt`]: { body: "long path" } });
	const nat = await tgz({ "package.json": { body: '{"name":"@x/linux-arm64"}' }, "bin": { body: "ELF", mode: 0o755 } });
	const dar = await tgz({ "package.json": { body: '{"name":"@x/darwin-arm64"}' } });
	const lock = {
		lockfileVersion: 3,
		packages: {
			"": { name: "root", dependencies: { a: "1" } },
			"node_modules/a": { version: "1.0.0", resolved: "https://r/a.tgz", integrity: a.integrity, hasInstallScript: true, bin: { acli: "cli.js" }, dependencies: { b: "2" }, optionalDependencies: { "@x/linux-arm64": "1", "@x/darwin-arm64": "1" } },
			"node_modules/a/node_modules/b": { version: "2.0.0", resolved: "https://r/b.tgz", integrity: b.integrity },
			"node_modules/@x/linux-arm64": { version: "1.0.0", resolved: "https://r/nat.tgz", integrity: nat.integrity, optional: true, os: ["linux"], cpu: ["arm64"], libc: ["glibc"] },
			"node_modules/@x/darwin-arm64": { version: "1.0.0", resolved: "https://r/dar.tgz", integrity: dar.integrity, optional: true, os: ["darwin"], cpu: ["arm64"], dependencies: { onlydarwin: "1" } },
			"node_modules/onlydarwin": { version: "1.0.0", resolved: "https://r/never.tgz", integrity: "sha512-AAAA", optional: true },
		},
	};
	const blobs: Record<string, Uint8Array> = { "https://r/a.tgz": a.bytes, "https://r/b.tgz": b.bytes, "https://r/nat.tgz": nat.bytes, "https://r/dar.tgz": dar.bytes };
	const fetched: string[] = [];
	const fakeFetch = async (u: string) => {
		fetched.push(u);
		const body = blobs[u];
		return body === undefined ? new Response("nope", { status: 404 }) : new Response(body, { headers: { "content-length": String(body.length) } });
	};
	return { lock, fakeFetch, fetched };
};

const run = async (lock: unknown, p: Platform, f: (u: string) => Promise<Response>) => {
	const ts = new TransformStream<Uint8Array, Uint8Array>();
	const outP = collect(ts.readable);
	const w = ts.writable.getWriter();
	const report = await materialize(JSON.stringify(lock), p, w, { fetch: f });
	await w.close();
	return { report, entries: await untar(await outP) };
};

test("checkList matches npm-install-checks", () => {
	assert.equal(checkList("linux", ["linux"]), true);
	assert.equal(checkList("linux", ["darwin", "win32"]), false);
	assert.equal(checkList("linux", ["!win32"]), true);
	assert.equal(checkList("win32", ["!win32"]), false);
	assert.equal(checkList("musl", ["any"]), true);
});

test("layout, platform selection, bins, modes, install scripts", async () => {
	const { lock, fakeFetch, fetched } = await fixture();
	const { report, entries } = await run(lock, LINUX_ARM64, fakeFetch);
	const byPath = new Map(entries.map((e) => [e.path, e]));
	assert.deepEqual(fetched.sort(), ["https://r/a.tgz", "https://r/b.tgz", "https://r/nat.tgz"]);
	assert.deepEqual(report.skipped, [{ path: "node_modules/@x/darwin-arm64", reason: "platform" }, { path: "node_modules/onlydarwin", reason: "optional-only-of-skipped" }]);
	assert.equal(byPath.get("node_modules/a/cli.js")?.mode, 0o755, "bin target executable");
	assert.equal(byPath.get("node_modules/a/package.json")?.mode, 0o644);
	assert.equal(byPath.get("node_modules/@x/linux-arm64/bin")?.mode, 0o755, "tarball exec bit kept");
	assert.equal(byPath.has("node_modules/a/.gitignore"), false);
	assert.equal(byPath.get("node_modules/a/.npmignore")?.body, "x", "pacote renames .gitignore");
	assert.equal(byPath.get(`node_modules/a/node_modules/b/${"deep/".repeat(30)}f.txt`)?.body, "long path", "pax long path");
	assert.deepEqual(byPath.get("node_modules/.bin/acli"), { path: "node_modules/.bin/acli", type: "2", mode: 0o777, body: "", link: "../a/cli.js" });
	assert.equal(byPath.get("node_modules/a/node_modules/")?.type, "5");
	assert.deepEqual(report.installScripts.map((s) => [s.path, s.scripts, s.lockHasInstallScript]), [
		["node_modules/a", { postinstall: "node x.js" }, true],
		["node_modules/a/node_modules/b", { install: "node-gyp rebuild" }, false],
	]);
	// darwin gets the other native package
	const d = await run(lock, { os: "darwin", cpu: "arm64", libc: "glibc" }, (await fixture()).fakeFetch).catch((e: unknown) => e);
	assert.ok(d instanceof Error && /never\.tgz: HTTP 404/.test(d.message), "darwin plan pulls onlydarwin (fixture has no tarball for it)");
});

test("deterministic output", async () => {
	const f = await fixture();
	const a = await run(f.lock, LINUX_ARM64, f.fakeFetch);
	const b = await run(f.lock, LINUX_ARM64, f.fakeFetch);
	assert.deepEqual(a.entries, b.entries);
	assert.equal(a.report.bytesOut, b.report.bytesOut);
});

test("fails closed on integrity mismatch and non-optional platform mismatch", async () => {
	const { lock, fakeFetch } = await fixture();
	const bad = structuredClone(lock);
	bad.packages["node_modules/a/node_modules/b"].integrity = lock.packages["node_modules/a"].integrity;
	await assert.rejects(run(bad, LINUX_ARM64, fakeFetch), /EINTEGRITY: node_modules\/a\/node_modules\/b/);
	const hard = structuredClone(lock);
	hard.packages["node_modules/@x/darwin-arm64"].optional = false;
	assert.throws(() => plan(parseLockfile(JSON.stringify(hard)), LINUX_ARM64), /EBADPLATFORM/);
	assert.equal(await verifyIntegrity(enc.encode("x"), "sha512-AAAA"), false);
});

test("musl selects musl package", () => {
	const lock = parseLockfile(JSON.stringify({ lockfileVersion: 3, packages: {
		"": { optionalDependencies: { g: "1", m: "1" } },
		"node_modules/g": { resolved: "https://r/g", integrity: "sha512-x", optional: true, os: ["linux"], libc: ["glibc"] },
		"node_modules/m": { resolved: "https://r/m", integrity: "sha512-x", optional: true, os: ["linux"], libc: ["musl"] },
	} }));
	assert.deepEqual(plan(lock, { os: "linux", cpu: "arm64", libc: "musl" }).tarballs.map((t) => t.path), ["node_modules/m"]);
	assert.deepEqual(plan(lock, LINUX_ARM64).tarballs.map((t) => t.path), ["node_modules/g"]);
});
