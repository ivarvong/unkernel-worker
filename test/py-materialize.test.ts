// node --test test/py-materialize.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, crc32, evalMarker, parseRequirement, parseVersion, pyCacheKey, pyMaterialize, PY_ENV, readZip, specMatches, type PyReport } from "../src/ci-server/py-materialize.ts";
import { readTar } from "../src/ci-server/materialize.ts";
import { pipRequirements } from "../src/ci-server/discover.ts";

const enc = new TextEncoder(), dec = new TextDecoder();
const V = (s: string) => { const v = parseVersion(s); assert.ok(v, s); return v; };

// A ZIP (wheel) built here: each file stored or deflated (CompressionStream "deflate-raw"), with its CRC-32.
async function zip(files: Record<string, string>, deflate = true): Promise<Uint8Array> {
	const parts: Uint8Array[] = [], cd: Uint8Array[] = [];
	let off = 0;
	for (const [path, body] of Object.entries(files)) {
		const raw = enc.encode(body), name = enc.encode(path);
		const data = deflate ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()) : raw;
		const lh = new Uint8Array(30 + name.length), l = new DataView(lh.buffer);
		l.setUint32(0, 0x04034b50, true); l.setUint16(8, deflate ? 8 : 0, true); l.setUint32(14, crc32(raw), true); l.setUint32(18, data.length, true); l.setUint32(22, raw.length, true); l.setUint16(26, name.length, true); lh.set(name, 30);
		const ch = new Uint8Array(46 + name.length), c = new DataView(ch.buffer);
		c.setUint32(0, 0x02014b50, true); c.setUint16(10, deflate ? 8 : 0, true); c.setUint32(16, crc32(raw), true); c.setUint32(20, data.length, true); c.setUint32(24, raw.length, true); c.setUint16(28, name.length, true); c.setUint32(38, (0o100644 << 16) >>> 0, true); c.setUint32(42, off, true); ch.set(name, 46);
		parts.push(lh, data); cd.push(ch); off += lh.length + data.length;
	}
	const cdLen = cd.reduce((n, x) => n + x.length, 0);
	const eocd = new Uint8Array(22), e = new DataView(eocd.buffer);
	e.setUint32(0, 0x06054b50, true); e.setUint16(8, cd.length, true); e.setUint16(10, cd.length, true); e.setUint32(12, cdLen, true); e.setUint32(16, off, true);
	const all = [...parts, ...cd, eocd], out = new Uint8Array(all.reduce((n, x) => n + x.length, 0));
	let o = 0; for (const x of all) { out.set(x, o); o += x.length; }
	return out;
}
const sha = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const wheel = (name: string, ver: string, requires: string[], extra: Record<string, string> = {}) => zip({
	[`${name}/__init__.py`]: `VERSION = "${ver}"\n`,
	[`${name}-${ver}.dist-info/METADATA`]: `Metadata-Version: 2.1\nName: ${name}\nVersion: ${ver}\n${requires.map((r) => `Requires-Dist: ${r}\n`).join("")}\nRequires-Dist: not-a-header-in-the-body\n`,
	[`${name}-${ver}.dist-info/WHEEL`]: "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
	...extra,
});

type Rel = Record<string, { filename: string; bytes: Uint8Array; requires_python?: string; badSha?: boolean }[]>;
async function fakePypi(pkgs: Record<string, Rel>): Promise<{ fetch: (u: string) => Promise<Response>; urls: string[] }> {
	const blobs = new Map<string, Uint8Array>(), json = new Map<string, string>(), urls: string[] = [];
	for (const [name, rels] of Object.entries(pkgs)) {
		const releases: Record<string, unknown[]> = {};
		for (const [v, files] of Object.entries(rels)) releases[v] = await Promise.all(files.map(async (f) => {
			const url = `https://files.test/${f.filename}`; blobs.set(url, f.bytes);
			return { filename: f.filename, url, packagetype: "bdist_wheel", requires_python: f.requires_python ?? null, yanked: false, digests: { sha256: f.badSha ? "0".repeat(64) : await sha(f.bytes) } };
		}));
		json.set(`https://pypi.test/pypi/${name}/json`, JSON.stringify({ releases }));
	}
	return { urls, fetch: async (u: string) => { urls.push(u); const j = json.get(u), b = blobs.get(u); return j !== undefined ? new Response(j) : b !== undefined ? new Response(b) : new Response("nope", { status: 404 }); } };
}
async function run(reqs: string[], pypi: { fetch: (u: string) => Promise<Response> }): Promise<{ rep: PyReport; tar: Uint8Array }> {
	const ts = new TransformStream<Uint8Array, Uint8Array>(), w = ts.writable.getWriter();
	const done = new Response(ts.readable).arrayBuffer();
	const rep = await pyMaterialize(reqs, w, { fetch: pypi.fetch, index: "https://pypi.test/pypi" });
	await w.close();
	return { rep, tar: new Uint8Array(await done) };
}
async function untar(b: Uint8Array): Promise<Map<string, { mode: number; body: string }>> {
	const m = new Map<string, { mode: number; body: string }>();
	await readTar(new Blob([b]).stream(), async (e, body) => { let s = ""; for await (const c of body) s += dec.decode(c, { stream: true }); m.set(e.path, { mode: e.mode, body: s }); });
	return m;
}

test("PEP 440 subset: ordering, specifiers, ~=, wildcards", () => {
	const order = ["1.0.dev1", "1.0a1", "1.0b2", "1.0rc1", "1.0", "1.0.post1", "1.0.1", "1.1", "2.0"];
	for (let i = 1; i < order.length; i++) assert.equal(compareVersions(V(order[i - 1]!), V(order[i]!)), -1, `${order[i - 1]} < ${order[i]}`);
	assert.equal(compareVersions(V("1.0"), V("1.0.0")), 0);
	assert.ok(specMatches(V("3.12.16"), { op: ">=", version: "3.8" }));
	assert.ok(!specMatches(V("3.12.16"), { op: "<", version: "3.11" }));
	assert.ok(specMatches(V("2.3.4"), { op: "~=", version: "2.2" }) && !specMatches(V("3.0"), { op: "~=", version: "2.2" }));
	assert.ok(specMatches(V("1.4.9"), { op: "==", version: "1.4.*" }) && !specMatches(V("1.5"), { op: "==", version: "1.4.*" }));
	assert.ok(specMatches(V("1.5"), { op: "!=", version: "1.4.*" }));
	assert.throws(() => parseRequirement("x===1"), /not supported/);
	assert.throws(() => parseRequirement("x @ https://example.com/x.whl"), /not supported/);
	assert.deepEqual(parseRequirement("Foo_Bar[Test, dev] (>=1.0,<2) ; python_version >= '3.8'"), { name: "foo-bar", extras: ["dev", "test"], specs: [{ op: ">=", version: "1.0" }, { op: "<", version: "2" }], marker: "python_version >= '3.8'" });
});

test("PEP 508 markers for the runtime (CPython 3.12.16 on Linux); unknown variables fail closed", () => {
	const t = (m: string, ex: string[] = []) => evalMarker(m, PY_ENV, ex);
	assert.equal(t('python_version < "3.11"'), false);
	assert.equal(t('python_version >= "3.8" and sys_platform != "win32"'), true);
	assert.equal(t('sys_platform == "win32" or (platform_system == "Linux" and os_name == "posix")'), true);
	assert.equal(t('implementation_name == "pypy"'), false);
	assert.equal(t('extra == "testing"'), false);
	assert.equal(t('extra == "Testing"', ["testing"]), true);
	assert.equal(t('"linux" in sys_platform'), true);
	assert.throws(() => t('platform_machine == "x86_64"'), /platform_machine is not known/);
});

test("pyMaterialize: resolves deps from each wheel's METADATA (markers, extras, newest final pure release), verifies sha256, deterministic tar with console scripts", async () => {
	const ep = "[console_scripts]\ntool = a.cli:main.run\n[other]\nx = y:z\n";
	const pypi = await fakePypi({
		a: { "1.0": [{ filename: "a-1.0-py3-none-any.whl", bytes: await wheel("a", "1.0", ["b>=1", 'c; sys_platform == "win32"', 'd; extra == "test"', 'e[fast]; python_version >= "3.8"'], { "a-1.0.dist-info/entry_points.txt": ep, "a-1.0.data/scripts/raw": "#!python\nprint(1)\n" }) }] },
		b: {
			"1.0": [{ filename: "b-1.0-py3-none-any.whl", bytes: await wheel("b", "1.0", [], {}), }],
			"1.5rc1": [{ filename: "b-1.5rc1-py3-none-any.whl", bytes: await wheel("b", "1.5rc1", []) }],
			"2.0": [{ filename: "b-2.0-cp312-cp312-manylinux_2_17_x86_64.whl", bytes: await wheel("b", "2.0", []) }],
			"1.2": [{ filename: "b-1.2-py3-none-any.whl", bytes: await wheel("b", "1.2", []), requires_python: ">=3.13" }],
		},
		e: { "0.9": [{ filename: "e-0.9-py2.py3-none-any.whl", bytes: await wheel("e", "0.9", ['f; extra == "fast"'], {}, ) }] },
		f: { "3.0": [{ filename: "f-3.0-py3-none-any.whl", bytes: await wheel("f", "3.0", [], {}, ), }] },
	});
	const one = await run(["a"], pypi);
	assert.deepEqual(one.rep.packages.map((p) => `${p.name}==${p.version}`), ["a==1.0", "b==1.0", "e==0.9", "f==3.0"]);
	assert.ok(!pypi.urls.some((u) => /\/(c|d)\/json$/.test(u)), "win32-only and extra-only requirements are not fetched");
	const two = await run(["a"], pypi);
	assert.deepEqual(one.tar, two.tar, "same resolution, same bytes");
	const files = await untar(one.tar);
	assert.equal(files.get("site/a/__init__.py")?.body, 'VERSION = "1.0"\n');
	assert.equal(files.get("site/b/__init__.py")?.body, 'VERSION = "1.0"\n');
	assert.ok(!files.has("site/a-1.0.data/scripts/raw"));
	assert.equal(files.get("bin/raw")?.body, "#!/usr/bin/env python3\nprint(1)\n");
	const tool = files.get("bin/tool")!;
	assert.equal(tool.mode, 0o755);
	assert.match(tool.body, /m\("a\.cli"\); \[f := getattr\(f, a\) for a in "main\.run"/);
	assert.ok(!files.has("bin/x"), "only [console_scripts]");
	assert.equal(await pyCacheKey(["b", "a"]), await pyCacheKey(["a", "b"]));
	assert.notEqual(await pyCacheKey(["a"]), await pyCacheKey(["a==1.0"]));
});

test("pyMaterialize fails closed: sha256 mismatch, no pure wheel, conflicting later constraint, bad CRC", async () => {
	const good = await wheel("b", "1.0", []);
	await assert.rejects(run(["b"], await fakePypi({ b: { "1.0": [{ filename: "b-1.0-py3-none-any.whl", bytes: good, badSha: true }] } })), /sha256 [0-9a-f]{64}, PyPI says 0{64}/);
	await assert.rejects(run(["b"], await fakePypi({ b: { "1.0": [{ filename: "b-1.0-cp312-cp312-linux_x86_64.whl", bytes: good }] } })), /no release with a pure-Python/);
	const pypi = await fakePypi({
		a: { "1.0": [{ filename: "a-1.0-py3-none-any.whl", bytes: await wheel("a", "1.0", ["b<1"]) }] },
		b: { "0.5": [{ filename: "b-0.5-py3-none-any.whl", bytes: await wheel("b", "0.5", []) }], "1.0": [{ filename: "b-1.0-py3-none-any.whl", bytes: good }] },
	});
	await assert.rejects(run(["a", "b"], pypi), /b: 1\.0 was chosen, but a later requirement needs <1/);
	const z = await zip({ "x.py": "hello" }, false);
	z[30 + "x.py".length] = z[30 + "x.py".length]! ^ 1; // flip one stored data byte
	await assert.rejects(readZip(z)[0]!.data(), /CRC-32 mismatch/);
});

test("pipRequirements: named requirements only; pip itself is the installer", () => {
	assert.deepEqual(pipRequirements("pip install pytest"), ["pytest"]);
	assert.deepEqual(pipRequirements("python -m pip install --upgrade pip"), []);
	assert.deepEqual(pipRequirements(`python3 -m pip install -q "pytest>=7" 'pyyaml==6.*' iniconfig`), ["pytest>=7", "pyyaml==6.*", "iniconfig"]);
	for (const l of ["pip install -e .", "pip install .", "pip install -r requirements.txt", "pip install --index-url https://x y", "pip install git+https://github.com/a/b", "pip install ./dist/x.whl", "npm ci"]) assert.equal(pipRequirements(l), null, l);
});
