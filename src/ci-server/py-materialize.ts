// SPDX-License-Identifier: MIT
// Host-side PyPI materializer for pure-Python wheels (the python counterpart of materialize.ts).
//
// A python job's `pip install <requirements>` (discover.ts) cannot run in the guest: the runtime pack's CPython has no
// _ssl and no pip. The Worker resolves the requirements against PyPI's JSON API instead, fetches each chosen version's
// py3-none-any wheel, verifies its sha256 against PyPI's digest, unzips it (a small ZIP reader over DecompressionStream
// "deflate-raw", CRC-32 checked) and emits ONE deterministic tar: site/<files> (PYTHONPATH) and bin/<console scripts>.
//
// Workers-compatible: only fetch, Web Streams, SubtleCrypto. No node: APIs.
//
// Resolution (deliberately small, fail closed): breadth-first from the requested names in sorted order; a name gets the
// highest non-yanked final release that satisfies every specifier seen for it so far and has a pure wheel whose
// requires_python admits PY_ENV; its Requires-Dist (from the wheel's own METADATA) are queued with markers evaluated
// for PY_ENV. A later specifier the chosen version does not satisfy is an error (no backtracking). A marker on an
// unknown variable is an error.
//
// Bounds (every one rejects; the caller must discard the output):
// - packages <= MAX_PACKAGES (256); one PyPI JSON body <= JSON_MAX (32 MiB); one wheel <= WHEEL_MAX (32 MiB); all
//   wheels held at once <= WHEELS_MAX (64 MiB, they are kept until the tar is written, sorted); one unzipped file
//   <= FILE_MAX (64 MiB).
// - each fetch attempt times out after opts.fetchTimeoutMs (default 30 000 ms); 3 attempts, 250/1000 ms backoff, retry
//   only on network error / 5xx / 429.
import { TarWriter } from "./materialize.ts";

/** The interpreter the tree is for: the runtime pack's CPython (tools/ci-runtime/pack.py) on Linux. */
export type PyEnv = { readonly pythonFull: string; readonly sysPlatform: string; readonly platformSystem: string; readonly osName: string };
export const PY_ENV: PyEnv = { pythonFull: "3.12.16", sysPlatform: "linux", platformSystem: "Linux", osName: "posix" };
export const PY_MATERIALIZER_VERSION = "1";

export type Op = "==" | "!=" | ">=" | "<=" | ">" | "<" | "~=";
export type Spec = { readonly op: Op; readonly version: string };
export type Requirement = { readonly name: string; readonly extras: readonly string[]; readonly specs: readonly Spec[]; readonly marker: string | null };
export type PyPackage = { readonly name: string; readonly version: string; readonly wheel: string; readonly sha256: string; readonly files: number; readonly scripts: readonly string[] };
export type PyReport = { readonly requested: readonly string[]; readonly packages: readonly PyPackage[]; readonly files: number; readonly bytesIn: number; readonly bytesOut: number; readonly warnings: readonly string[] };
export type PyOptions = {
	readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
	readonly index?: string;
	readonly env?: PyEnv;
	readonly fetchTimeoutMs?: number;
};

const MiB = 1024 * 1024;
const MAX_PACKAGES = 256, JSON_MAX = 32 * MiB, WHEEL_MAX = 32 * MiB, WHEELS_MAX = 64 * MiB, FILE_MAX = 64 * MiB;
const dec = new TextDecoder(), enc = new TextEncoder();
const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** PEP 503 name normalization. */
export const normalize = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, "-");

// ---------- versions (PEP 440 subset: N(.N)*[{a|b|rc}N][.postN][.devN], optional "v" and epoch 0) ----------

type Ver = { readonly rel: readonly number[]; readonly pre: readonly [number, number] | null; readonly post: number | null; readonly dev: number | null };
const PRE: Readonly<Record<string, number>> = { a: 0, alpha: 0, b: 1, beta: 1, c: 2, rc: 2, pre: 2, preview: 2 };
export const parseVersion = (s: string): Ver | null => {
	const m = /^v?(?:0!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:(?:[-_.]?(?:post|rev|r)[-_.]?(\d*))|-(\d+))?(?:[-_.]?dev[-_.]?(\d*))?$/i.exec(s.trim());
	if (!m) return null;
	const pre = m[2] === undefined ? null : [PRE[m[2].toLowerCase()]!, Number(m[3] || 0)] as const;
	const post = m[4] !== undefined ? Number(m[4] || 0) : m[5] !== undefined ? Number(m[5]) : null;
	return { rel: m[1]!.split(".").map(Number), pre, post, dev: m[6] === undefined ? null : Number(m[6] || 0) };
};
const cmpNum = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
export const compareVersions = (a: Ver, b: Ver): number => {
	const n = Math.max(a.rel.length, b.rel.length);
	for (let i = 0; i < n; i++) { const c = cmpNum(a.rel[i] ?? 0, b.rel[i] ?? 0); if (c) return c; }
	// pre: a dev-only release sorts before any pre-release, a final after; post and dev as PEP 440 orders them.
	const preKey = (v: Ver): [number, number] => (v.pre !== null ? [v.pre[0], v.pre[1]] : v.post === null && v.dev !== null ? [-1, 0] : [9, 0]);
	const [pa, pb] = [preKey(a), preKey(b)];
	const cp = cmpNum(pa[0], pb[0]) || cmpNum(pa[1], pb[1]);
	if (cp) return cp;
	const cpost = cmpNum(a.post ?? -1, b.post ?? -1);
	if (cpost) return cpost;
	return cmpNum(a.dev ?? Infinity, b.dev ?? Infinity);
};
const isPre = (v: Ver): boolean => v.pre !== null || v.dev !== null;

/** One specifier against a version. `==X.*` / `!=X.*` are prefix matches; `~=X.Y` is `>=X.Y, ==X.*`. */
export const specMatches = (v: Ver, s: Spec): boolean => {
	const wild = (s.op === "==" || s.op === "!=") && s.version.endsWith(".*");
	if (wild) {
		const p = parseVersion(s.version.slice(0, -2));
		if (p === null) throw new Error(`version specifier ${s.op}${s.version}: not PEP 440`);
		const hit = p.rel.every((x, i) => (v.rel[i] ?? 0) === x);
		return s.op === "==" ? hit : !hit;
	}
	const t = parseVersion(s.version);
	if (t === null) throw new Error(`version specifier ${s.op}${s.version}: not PEP 440`);
	const c = compareVersions(v, t);
	switch (s.op) {
		case "==": return c === 0;
		case "!=": return c !== 0;
		case ">=": return c >= 0;
		case "<=": return c <= 0;
		case ">": return c > 0;
		case "<": return c < 0;
		case "~=": {
			if (t.rel.length < 2) throw new Error(`version specifier ~=${s.version}: needs two release segments`);
			return c >= 0 && t.rel.slice(0, -1).every((x, i) => (v.rel[i] ?? 0) === x);
		}
		default: { const never: never = s.op; throw new Error(`op ${String(never)}`); }
	}
};
const SPEC = /^\s*(===|==|!=|>=|<=|~=|>|<)\s*([A-Za-z0-9.*+!_-]+)\s*$/;
export const parseSpecs = (s: string): Spec[] => s.trim() === "" ? [] : s.split(",").map((x) => {
	const m = SPEC.exec(x);
	if (!m || m[1] === "===") throw new Error(`version specifier "${x.trim()}": not supported`);
	return { op: m[1] as Op, version: m[2]! };
});

// ---------- requirements and markers (PEP 508 subset: no URLs) ----------

/** `name[extra,..] (specs) ; marker` or `name[extra] specs ; marker`. */
export const parseRequirement = (s: string): Requirement => {
	const [head, ...mk] = s.split(";");
	const m = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?\s*(?:\(([^)]*)\)|([^@]*))\s*$/.exec(head!);
	if (!m) throw new Error(`requirement "${s.trim()}": not supported (only name[extras] specifiers ; marker)`);
	const extras = (m[2] ?? "").split(",").map((x) => normalize(x.trim())).filter((x) => x !== "").sort();
	const marker = mk.join(";").trim();
	return { name: normalize(m[1]!), extras, specs: parseSpecs(m[3] ?? m[4] ?? ""), marker: marker === "" ? null : marker };
};

type Tok = { k: "str" | "var" | "op" | "and" | "or" | "(" | ")"; v: string };
const lex = (s: string): Tok[] => {
	const out: Tok[] = [];
	const re = /\s*(?:("[^"]*"|'[^']*')|(\(|\))|(===|==|!=|<=|>=|~=|<|>|not\s+in\b|in\b)|(and\b|or\b)|([A-Za-z_][A-Za-z0-9_.]*))/y;
	let i = 0;
	while (i < s.length) {
		if (/^\s*$/.test(s.slice(i))) break;
		re.lastIndex = i;
		const m = re.exec(s);
		if (!m) throw new Error(`marker "${s}": cannot parse at ${i}`);
		i = re.lastIndex;
		if (m[1] !== undefined) out.push({ k: "str", v: m[1].slice(1, -1) });
		else if (m[2] !== undefined) out.push({ k: m[2] as "(" | ")", v: m[2] });
		else if (m[3] !== undefined) out.push({ k: "op", v: m[3].replace(/\s+/, " ") });
		else if (m[4] !== undefined) out.push({ k: m[4] as "and" | "or", v: m[4] });
		else out.push({ k: "var", v: m[5]! });
	}
	return out;
};
const VERSION_VARS = new Set(["python_version", "python_full_version", "implementation_version"]);
/** Evaluate a PEP 508 marker for env with the given extras. An unknown variable is an error (fail closed). */
export const evalMarker = (marker: string, env: PyEnv, extras: readonly string[]): boolean => {
	const [maj, min] = env.pythonFull.split(".");
	const vars: Readonly<Record<string, string>> = {
		python_version: `${maj}.${min}`, python_full_version: env.pythonFull, implementation_version: env.pythonFull,
		os_name: env.osName, sys_platform: env.sysPlatform, platform_system: env.platformSystem,
		implementation_name: "cpython", platform_python_implementation: "CPython",
	};
	const t = lex(marker);
	let p = 0;
	const value = (): { s: string; isVar: string | null } => {
		const x = t[p++];
		if (x?.k === "str") return { s: x.v, isVar: null };
		if (x?.k === "var") {
			if (x.v === "extra") return { s: "", isVar: "extra" };
			const v = vars[x.v];
			if (v === undefined) throw new Error(`marker "${marker}": variable ${x.v} is not known for this runtime`);
			return { s: v, isVar: x.v };
		}
		throw new Error(`marker "${marker}": expected a value`);
	};
	const cmp = (): boolean => {
		if (t[p]?.k === "(") { p++; const r = or(); if (t[p++]?.k !== ")") throw new Error(`marker "${marker}": missing )`); return r; }
		const a = value(), opTok = t[p++], b = value();
		if (opTok?.k !== "op") throw new Error(`marker "${marker}": expected an operator`);
		const op = opTok.v;
		if (a.isVar === "extra" || b.isVar === "extra") {
			const lit = normalize(a.isVar === "extra" ? b.s : a.s);
			if (op === "==") return extras.includes(lit);
			if (op === "!=") return !extras.includes(lit);
			throw new Error(`marker "${marker}": extra ${op}`);
		}
		if (op === "in") return b.s.includes(a.s);
		if (op === "not in") return !b.s.includes(a.s);
		const versionish = (a.isVar !== null && VERSION_VARS.has(a.isVar)) || (b.isVar !== null && VERSION_VARS.has(b.isVar));
		const va = parseVersion(a.s);
		if (versionish && va !== null && op !== "===") return specMatches(va, { op: op as Op, version: b.s });
		if (op === "==") return a.s === b.s;
		if (op === "!=") return a.s !== b.s;
		throw new Error(`marker "${marker}": ${op} on strings`);
	};
	const and = (): boolean => { let r = cmp(); while (t[p]?.k === "and") { p++; const x = cmp(); r = r && x; } return r; };
	const or = (): boolean => { let r = and(); while (t[p]?.k === "or") { p++; const x = and(); r = r || x; } return r; };
	const r = or();
	if (p !== t.length) throw new Error(`marker "${marker}": trailing tokens`);
	return r;
};

// ---------- ZIP (wheels) ----------

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export const crc32 = (b: Uint8Array): number => { let c = 0xffffffff; for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export type ZipEntry = { readonly path: string; readonly mode: number; readonly data: () => Promise<Uint8Array> };
/** The file entries of a ZIP (stored or deflated; no ZIP64, no encryption). Paths must be relative with no `..`. */
export const readZip = (z: Uint8Array): ZipEntry[] => {
	const dv = new DataView(z.buffer, z.byteOffset, z.byteLength);
	let eocd = -1;
	for (let i = z.length - 22; i >= Math.max(0, z.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
	if (eocd < 0) throw new Error("zip: no end of central directory");
	const count = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
	if (count === 0xffff || cdOff === 0xffffffff) throw new Error("zip: ZIP64 is not supported");
	const out: ZipEntry[] = [];
	let o = cdOff;
	for (let k = 0; k < count; k++) {
		if (o + 46 > z.length || dv.getUint32(o, true) !== 0x02014b50) throw new Error("zip: bad central directory");
		const flags = dv.getUint16(o + 8, true), method = dv.getUint16(o + 10, true), crc = dv.getUint32(o + 16, true);
		const csize = dv.getUint32(o + 20, true), usize = dv.getUint32(o + 24, true);
		const nlen = dv.getUint16(o + 28, true), xlen = dv.getUint16(o + 30, true), clen = dv.getUint16(o + 32, true);
		const attr = dv.getUint32(o + 38, true), lho = dv.getUint32(o + 42, true);
		const path = dec.decode(z.subarray(o + 46, o + 46 + nlen));
		o += 46 + nlen + xlen + clen;
		if (path.endsWith("/")) continue;
		if (flags & 1) throw new Error(`zip: ${path}: encrypted`);
		if (path.startsWith("/") || path.includes("\\") || path.split("/").some((s) => s === ".." || s === "")) throw new Error(`zip: ${path}: unsafe path`);
		if (usize > FILE_MAX || csize === 0xffffffff) throw new Error(`zip: ${path}: ${usize} B, over ${FILE_MAX}`);
		if (method !== 0 && method !== 8) throw new Error(`zip: ${path}: method ${method}`);
		if (dv.getUint32(lho, true) !== 0x04034b50) throw new Error(`zip: ${path}: bad local header`);
		const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
		if (start + csize > z.length) throw new Error(`zip: ${path}: truncated`);
		const raw = z.subarray(start, start + csize);
		const exec = ((attr >>> 16) & 0o111) !== 0;
		out.push({ path, mode: exec ? 0o755 : 0o644, data: async () => {
			const b = method === 0 ? raw : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
			if (b.length !== usize) throw new Error(`zip: ${path}: ${b.length} B, header says ${usize}`);
			if (crc32(b) !== crc) throw new Error(`zip: ${path}: CRC-32 mismatch`);
			return b;
		} });
	}
	return out;
};

// ---------- fetch ----------

async function fetchBytes(f: NonNullable<PyOptions["fetch"]>, url: string, max: number, timeoutMs: number): Promise<Uint8Array> {
	let last = "";
	for (let attempt = 0; attempt < 3; attempt++) {
		if (attempt) await new Promise((r) => setTimeout(r, attempt === 1 ? 250 : 1000));
		let res: Response;
		try { res = await f(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json, */*" } }); }
		catch (e) { last = `${url}: ${String((e as Error).message ?? e)}`; continue; }
		if (res.status >= 500 || res.status === 429) { await res.body?.cancel(); last = `${url}: HTTP ${res.status}`; continue; }
		if (!res.ok || res.body === null) { await res.body?.cancel(); throw new Error(`${url}: HTTP ${res.status}`); }
		const parts: Uint8Array[] = [];
		let n = 0;
		for await (const c of res.body) { n += c.length; if (n > max) { throw new Error(`${url}: over ${max} B`); } parts.push(c); }
		const out = new Uint8Array(n);
		let o = 0;
		for (const c of parts) { out.set(c, o); o += c.length; }
		return out;
	}
	throw new Error(last);
}

// ---------- resolve + materialize ----------

type PypiFile = { filename?: unknown; url?: unknown; digests?: { sha256?: unknown }; requires_python?: unknown; yanked?: unknown; packagetype?: unknown };
type Chosen = { name: string; version: string; ver: Ver; wheel: string; url: string; sha256: string; bytes: Uint8Array; entries: ZipEntry[]; distInfo: string };

/** A pure wheel: py3-none-any (or a py2.py3 / py3x tag set) whose requires_python admits env. */
const pureWheel = (files: readonly PypiFile[], env: PyEnv): PypiFile | null => {
	const py = parseVersion(env.pythonFull)!;
	const ok = files.filter((f) => typeof f.filename === "string" && f.packagetype === "bdist_wheel" && f.yanked !== true && /-(?:py2\.)?py3(?:\d*)-none-any\.whl$/.test(f.filename) && typeof f.url === "string" && typeof f.digests?.sha256 === "string")
		.filter((f) => { try { return typeof f.requires_python !== "string" || f.requires_python.trim() === "" || parseSpecs(f.requires_python).every((s) => specMatches(py, s)); } catch { return false; } });
	return ok.sort((a, b) => String(a.filename).localeCompare(String(b.filename)))[0] ?? null;
};

/** The materialized tree's cache key: generation, materializer, interpreter, and the sorted normalized requirement list. */
export const pyCacheKey = async (reqs: readonly string[], env: PyEnv = PY_ENV): Promise<string> =>
	hex(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(["pypi", PY_MATERIALIZER_VERSION, env, [...reqs].map((r) => r.trim()).sort()]))));

/** Resolve reqs (PEP 508 strings) on PyPI, then write the tree as one tar to out (site/..., bin/...). */
export async function pyMaterialize(reqs: readonly string[], out: WritableStreamDefaultWriter<Uint8Array>, opts: PyOptions = {}): Promise<PyReport> {
	const f = opts.fetch ?? ((u: string, i: RequestInit) => fetch(u, i));
	const index = opts.index ?? "https://pypi.org/pypi", env = opts.env ?? PY_ENV, tmo = opts.fetchTimeoutMs ?? 30_000;
	const warnings: string[] = [];
	const constraints = new Map<string, Spec[]>(), extrasOf = new Map<string, Set<string>>();
	const chosen = new Map<string, Chosen>();
	const queue: Requirement[] = [...reqs].map(parseRequirement).sort((a, b) => a.name.localeCompare(b.name));
	let bytesIn = 0;
	while (queue.length) {
		const rq = queue.shift()!;
		if (rq.marker !== null && !evalMarker(rq.marker, env, [])) continue;
		const cs = [...(constraints.get(rq.name) ?? []), ...rq.specs];
		constraints.set(rq.name, cs);
		const ex = extrasOf.get(rq.name) ?? new Set<string>();
		const newExtras = rq.extras.filter((x) => !ex.has(x));
		for (const x of rq.extras) ex.add(x);
		extrasOf.set(rq.name, ex);
		const have = chosen.get(rq.name);
		if (have) {
			const bad = cs.find((s) => !specMatches(have.ver, s));
			if (bad) throw new Error(`${rq.name}: ${have.version} was chosen, but a later requirement needs ${bad.op}${bad.version} (no backtracking)`);
			if (newExtras.length) queue.push(...requiresOf(have, newExtras, env));
			continue;
		}
		if (chosen.size >= MAX_PACKAGES) throw new Error(`more than ${MAX_PACKAGES} packages`);
		const meta = JSON.parse(dec.decode(await fetchBytes(f, `${index}/${rq.name}/json`, JSON_MAX, tmo))) as { releases?: Record<string, PypiFile[]> };
		const cands = Object.entries(meta.releases ?? {}).flatMap(([v, files]) => { const pv = parseVersion(v); return pv === null ? [] : [{ v, pv, files }]; })
			.filter((c) => (!isPre(c.pv) || cs.some((s) => { const t = parseVersion(s.version.replace(/\.\*$/, "")); return t !== null && isPre(t); })) && cs.every((s) => specMatches(c.pv, s)))
			.sort((a, b) => compareVersions(b.pv, a.pv));
		const pick = cands.map((c) => ({ c, w: pureWheel(c.files, env) })).find((x) => x.w !== null);
		if (!pick || !pick.w) throw new Error(`${rq.name}${cs.map((s) => s.op + s.version).join(",")}: no release with a pure-Python (py3-none-any) wheel for CPython ${env.pythonFull}${cands.length ? ` (newest match ${cands[0]!.v})` : ""}`);
		const url = String(pick.w.url), want = String(pick.w.digests?.sha256).toLowerCase();
		const bytes = await fetchBytes(f, url, WHEEL_MAX, tmo);
		bytesIn += bytes.length;
		if (bytesIn > WHEELS_MAX) throw new Error(`wheels over ${WHEELS_MAX} B in all`);
		const got = hex(await crypto.subtle.digest("SHA-256", bytes));
		if (got !== want) throw new Error(`${String(pick.w.filename)}: sha256 ${got}, PyPI says ${want}`);
		const entries = readZip(bytes);
		const distInfo = [...new Set(entries.map((e) => e.path.split("/")[0]!).filter((d) => d.endsWith(".dist-info")))];
		if (distInfo.length !== 1) throw new Error(`${String(pick.w.filename)}: ${distInfo.length} .dist-info directories`);
		const c: Chosen = { name: rq.name, version: pick.c.v, ver: pick.c.pv, wheel: String(pick.w.filename), url, sha256: got, bytes, entries, distInfo: distInfo[0]! };
		const wheelMeta = dec.decode(await (entries.find((e) => e.path === `${c.distInfo}/WHEEL`)?.data() ?? Promise.reject(new Error(`${c.wheel}: no WHEEL`))));
		if (!/^Root-Is-Purelib:\s*true\s*$/im.test(wheelMeta)) throw new Error(`${c.wheel}: Root-Is-Purelib is not true`);
		c.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		chosen.set(rq.name, c);
		queue.push(...await metadataRequires(c, [...ex], env));
	}

	// The tree, in name order (each wheel's files in path order): deterministic for the same resolution.
	const tw = new TarWriter(out, 0);
	const seen = new Set<string>();
	const pkgs: PyPackage[] = [];
	let files = 0;
	for (const c of [...chosen.values()].sort((a, b) => a.name.localeCompare(b.name))) {
		const dataDir = c.distInfo.replace(/\.dist-info$/, ".data");
		const scripts: string[] = [];
		let n = 0;
		const put = async (path: string, mode: number, b: Uint8Array) => {
			if (seen.has(path)) throw new Error(`${c.wheel}: ${path} is also in another wheel`);
			seen.add(path); await tw.file(path, mode, b.length, [b]); n++;
		};
		for (const e of c.entries) {
			const [top, kind, ...rest] = e.path.split("/");
			if (top !== dataDir) { await put(`site/${e.path}`, e.mode, await e.data()); continue; }
			if (kind === "purelib" || kind === "platlib") await put(`site/${rest.join("/")}`, e.mode, await e.data());
			else if (kind === "scripts") {
				const b = await e.data();
				// `#!python` (pip rewrites it) -> the PATH's python3.
				const t = /^#!python[^\n]*\n/.test(dec.decode(b.subarray(0, 64))) ? enc.encode(dec.decode(b).replace(/^#!python[^\n]*\n/, "#!/usr/bin/env python3\n")) : b;
				await put(`bin/${rest.join("/")}`, 0o755, t); scripts.push(rest.join("/"));
			} else warnings.push(`${c.wheel}: ${e.path} not installed (.data/${kind ?? ""})`);
		}
		const ep = c.entries.find((e) => e.path === `${c.distInfo}/entry_points.txt`);
		for (const [name, target] of ep ? consoleScripts(dec.decode(await ep.data())) : []) {
			const m = /^([A-Za-z_][\w.]*)\s*:\s*([A-Za-z_][\w.]*)$/.exec(target);
			if (!m || !/^[\w.-]+$/.test(name)) { warnings.push(`${c.wheel}: console script ${name} = ${target} not supported`); continue; }
			const body = `#!/bin/sh\n# ${c.name} ${c.version} console script (py-materialize.ts)\nexec python3 -c 'import sys; from importlib import import_module as m; sys.argv[0] = "${name}"; f = m("${m[1]}"); [f := getattr(f, a) for a in "${m[2]}".split(".")]; sys.exit(f())' "$@"\n`;
			await put(`bin/${name}`, 0o755, enc.encode(body)); scripts.push(name);
		}
		files += n;
		pkgs.push({ name: c.name, version: c.version, wheel: c.wheel, sha256: c.sha256, files: n, scripts });
	}
	await tw.end();
	return { requested: [...reqs], packages: pkgs, files, bytesIn, bytesOut: tw.bytes, warnings };
}

/** [console_scripts] of an entry_points.txt, in file order. */
const consoleScripts = (t: string): [string, string][] => {
	const out: [string, string][] = [];
	let sec = "";
	for (const l of t.split("\n").map((x) => x.trim())) {
		if (l === "" || l.startsWith("#") || l.startsWith(";")) continue;
		const s = /^\[(.+)\]$/.exec(l);
		if (s) { sec = s[1]!.trim(); continue; }
		const eq = l.indexOf("=");
		if (sec === "console_scripts" && eq > 0) out.push([l.slice(0, eq).trim(), l.slice(eq + 1).trim().replace(/\s*\[.*\]$/, "")]);
	}
	return out;
};
const requiresCache = new WeakMap<Chosen, string[]>();
async function metadataRequires(c: Chosen, extras: readonly string[], env: PyEnv): Promise<Requirement[]> {
	const e = c.entries.find((x) => x.path === `${c.distInfo}/METADATA`);
	if (!e) throw new Error(`${c.wheel}: no METADATA`);
	const t = dec.decode(await e.data());
	const head = t.split(/\r?\n\r?\n/)[0]!;
	requiresCache.set(c, [...head.matchAll(/^Requires-Dist:\s*(.+)$/gim)].map((m) => m[1]!.trim()));
	return requiresOf(c, extras, env);
}
/** c's Requires-Dist whose marker holds for env and extras (the extras only gate; they are not passed down). */
function requiresOf(c: Chosen, extras: readonly string[], env: PyEnv): Requirement[] {
	return (requiresCache.get(c) ?? []).map(parseRequirement).filter((r) => r.marker === null || evalMarker(r.marker, env, extras)).map((r) => ({ ...r, marker: null }));
}
