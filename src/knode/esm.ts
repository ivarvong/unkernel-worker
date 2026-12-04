// @ts-nocheck -- ported prototype (experiments-2026-11-29 nodeperf); strict-mode cleanup (noUncheckedIndexedAccess) is follow-up work.
// SPDX-License-Identifier: MIT
// knode ESM (nodeperf): node's ES module graph built on the host. Each module fetched from the guest is
// type-stripped if it is TypeScript (sucrase, the strip-only subset node runs, unused imports kept), its
// specifiers are resolved as node does (exact relative paths, package exports with the import condition,
// self-reference, builtins) and rewritten to the loader's module names (the absolute path without the
// leading slash), and it becomes one {js} module of the dynamic worker. Builtins whose state is the guest's
// (fs, process, os, child_process, ...) go to shim modules over the run's bridged objects.
import { transform } from "sucrase";
import { parse } from "es-module-lexer/js";

export type EsmCtx = {
	fsv: Record<string, Record<string, unknown>>;
	batch(list: { op: string; path: string }[]): Promise<void>;
	statKind(p: string): Promise<number>; // S_IFMT bits, 0 for missing
	readText(p: string): Promise<string | null>;
	statKey(p: string): string;
};
const S_IFREG = 0o100000, S_IFDIR = 0o040000;
/** Builtins served from the run's bridged objects, with the named exports node gives. */
export const SHIMS: Record<string, string[]> = {
	fs: "readFileSync existsSync statSync lstatSync readdirSync realpathSync accessSync writeFileSync appendFileSync mkdirSync unlinkSync rmSync openSync writeSync readSync fstatSync closeSync fsyncSync fdatasyncSync ftruncateSync utimesSync chmodSync renameSync copyFileSync watch watchFile unwatchFile constants Stats Dirent promises readFile stat lstat readdir realpath access writeFile appendFile mkdir unlink rm rename copyFile open close fstat utimes chmod exists createReadStream createWriteStream mkdtempSync rmdirSync".split(" "),
	"fs/promises": "readFile stat lstat readdir realpath access writeFile appendFile mkdir unlink rm rename copyFile open close fstat utimes chmod".split(" "),
	process: "argv env cwd exit platform nextTick stdout stderr stdin hrtime versions version arch pid exitCode on once emit memoryUsage execPath execArgv".split(" "),
	os: "EOL platform arch type release hostname homedir tmpdir cpus availableParallelism totalmem freemem endianness userInfo loadavg uptime networkInterfaces constants".split(" "),
	module: "createRequire builtinModules".split(" "),
	child_process: "spawn spawnSync exec execSync execFile execFileSync fork".split(" "),
	worker_threads: "Worker isMainThread parentPort workerData threadId".split(" "),
	net: "createServer connect Socket Server createConnection isIP isIPv4 isIPv6".split(" "),
	http: "createServer request get Agent STATUS_CODES METHODS Server globalAgent".split(" "),
	https: "createServer request get Agent Server globalAgent".split(" "),
	test: "test describe it before after beforeEach afterEach mock suite".split(" "),
	timers: "setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate".split(" "),
	"timers/promises": "setTimeout setImmediate".split(" "),
	tty: "isatty".split(" "), inspector: [], vm: "runInNewContext runInThisContext Script createContext".split(" "), readline: "createInterface".split(" "),
};
const NATIVE = new Set("path path/posix util buffer events assert assert/strict url string_decoder crypto stream stream/promises stream/web zlib querystring perf_hooks diagnostics_channel async_hooks dns punycode".split(" "));

/** A CommonJS source's dynamic `import(x)` becomes `__knode_cimp(x)` (a factory parameter: knode's import from this file): workerd's own import() knows only
 * the dynamic worker's modules, so eslint's `import("file:///…/eslint.config.js?mtime=…")` (lib/config/config-loader.js)
 * failed with "Module not found". The lexer finds real dynamic imports only (not `x.import(`, comments or strings). A
 * source the lexer cannot parse is left as it is. */
export function cjsDynImport(src: string): string {
	let imps: readonly { d: number; ss: number }[];
	try { imps = parse(src)[0]; } catch { return src; }
	let out = src;
	for (const im of [...imps].filter((x) => x.d > -1).sort((a, b) => b.ss - a.ss)) out = out.slice(0, im.ss) + "__knode_cimp" + out.slice(im.d);
	return out;
}

/** Node's module scope binds only exports, require, module, __filename and __dirname (CommonJS; nothing in ESM). knode's
 * other per-module values (process, console, Buffer, the timers, global, and require in ESM) are globals in node, so a
 * module may declare its own (`var Buffer = …`, `const global = …`, `const require = createRequire(…)`): they are the
 * outer factory's parameters and the body runs in an inner function, where a top-level declaration shadows them as it
 * shadows a global in node instead of a SyntaxError ("Identifier 'Buffer' has already been declared"). */
const KNODE_GLOBALS = "process, console, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, global";
const CJS_SCOPE = "exports, require, module, __filename, __dirname";
const ESM_SCOPE = "exports, __r, __knode_imp, __knode_meta";
/** The factory source for a CommonJS module body (rt.js `run` calls it with these 16 arguments). */
export function cjsFactory(body: string): string {
	return `function (${CJS_SCOPE}, ${KNODE_GLOBALS}, __knode_cimp) { return (function (${CJS_SCOPE}) {${body}\n}).call(this, ${CJS_SCOPE}); }`;
}
/** The factory source for a transformed ES module body (rt.js `evalEsm` calls it with these 16 arguments). */
export function esmFactory(body: string): string {
	return `async function (${ESM_SCOPE}, module, ${KNODE_GLOBALS}, require) { return (async function (${ESM_SCOPE}) {${body}\n}).call(this, ${ESM_SCOPE}); }`;
}

export function makeEsm(ctx: EsmCtx) {
	const code = new Map<string, string>(); // module name -> source
	const kinds = new Map<string, "esm" | "cjs" | "json">();
	const dyn: Record<string, string> = {}; // referrer \0 spec -> module name, for computed dynamic imports
	const typeCache = new Map<string, string>();
	const strip = new Map<string, { key: string; out: string }>(); // a module-level cache would outlive the session; fine per DO isolate
	const nameOf = (p: string) => p.slice(1);
	const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
	const norm = (p: string) => { const o: string[] = []; for (const x of p.split("/")) { if (!x || x === ".") continue; if (x === "..") o.pop(); else o.push(x); } return "/" + o.join("/"); };
	async function pkgType(dir: string): Promise<string> {
		if (typeCache.has(dir)) return typeCache.get(dir)!;
		let t = "commonjs";
		if ((await ctx.statKind(dir + "/package.json")) === S_IFREG) { try { t = JSON.parse((await ctx.readText(dir + "/package.json")) ?? "{}").type ?? "commonjs"; } catch {} }
		else if (dir !== "/" && !dir.endsWith("/node_modules")) t = await pkgType(dirOf(dir));
		typeCache.set(dir, t);
		return t;
	}
	async function format(p: string): Promise<"esm" | "cjs" | "json"> {
		if (/\.(mjs|mts)$/.test(p)) return "esm";
		if (/\.(cjs|cts)$/.test(p)) return "cjs";
		if (p.endsWith(".json")) return "json";
		if ((await pkgType(dirOf(p))) === "module") return "esm";
		// node 24: no "type" -> module syntax detection (and .ts is type-stripped either way)
		const src = await ctx.readText(p);
		if (src === null) return "cjs";
		try { const code0 = /\.(ts|mts|cts)$/.test(p) ? transform(src, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: true, filePath: p }).code : src; const r = parse(code0) as unknown as [unknown[], unknown[], boolean, boolean]; return r[3] ? "esm" : "cjs"; } catch { return "cjs"; }
	}
	/** A CommonJS .ts source, type-stripped. */
	const stripCjs = (p: string, src: string) => cjsDynImport(/\.(ts|cts)$/.test(p) ? transform(src, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: true, filePath: p }).code : src);
	const pick = (t: unknown, conds: string[]): string | null => {
		if (typeof t === "string") return t;
		if (Array.isArray(t)) { for (const x of t) { const r = pick(x, conds); if (r) return r; } return null; }
		if (t && typeof t === "object") for (const [k, v] of Object.entries(t)) if (conds.includes(k)) { const r = pick(v, conds); if (r) return r; }
		return null;
	};
	function exportsTarget(exp: unknown, sub: string, conds: string[]): string | null {
		if (typeof exp === "string" || Array.isArray(exp)) return sub === "." ? pick(exp, conds) : null;
		if (!exp || typeof exp !== "object") return null;
		const keys = Object.keys(exp);
		if (!keys.some((k) => k.startsWith("."))) return sub === "." ? pick(exp, conds) : null;
		const e = exp as Record<string, unknown>;
		if (e[sub] !== undefined) return pick(e[sub], conds);
		for (const k of keys) { const star = k.indexOf("*"); if (star < 0) continue; const pre = k.slice(0, star), post = k.slice(star + 1); if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) { const t = pick(e[k], conds); if (t) return t.replace(/\*/g, sub.slice(pre.length, sub.length - post.length)); } }
		return null;
	}
	/** node's ESM resolution, enough for apps and their packages. Returns an absolute path, "builtin:x", or null. */
	async function resolve(spec: string, from: string): Promise<string | null> {
		const b = spec.startsWith("node:") ? spec.slice(5) : spec;
		if (SHIMS[b] || NATIVE.has(b)) return "builtin:" + b;
		// A file: URL names a path; its ?query/#hash (eslint's `?mtime=` cache buster) is not part of it, as in node.
		if (spec.startsWith("file://")) spec = decodeURIComponent(spec.slice(7).replace(/[?#].*$/s, ""));
		if (/^(\.\.?(\/|$)|\/)/.test(spec)) { const p = norm(spec.startsWith("/") ? spec : dirOf(from) + "/" + spec); return (await ctx.statKind(p)) === S_IFREG ? p : null; }
		const parts = spec.split("/"); const pkg = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
		const sub = "." + spec.slice(pkg.length);
		const conds = ["import", "node", "default", "module"];
		// self-reference: the nearest package.json with this name and exports
		for (let d = dirOf(from); ; d = dirOf(d)) {
			if ((await ctx.statKind(d + "/package.json")) === S_IFREG) { try { const j = JSON.parse((await ctx.readText(d + "/package.json")) ?? "{}"); if (j.name === pkg && j.exports) { const t = exportsTarget(j.exports, sub, conds); if (t) return norm(d + "/" + t); } } catch {} break; }
			if (d === "/") break;
		}
		for (let d = dirOf(from); ; d = dirOf(d)) {
			if (!d.endsWith("/node_modules")) {
				const root = norm(d + "/node_modules/" + pkg);
				if ((await ctx.statKind(root)) === S_IFDIR) {
					let j: Record<string, unknown> = {};
					if ((await ctx.statKind(root + "/package.json")) === S_IFREG) { try { j = JSON.parse((await ctx.readText(root + "/package.json")) ?? "{}"); } catch {} }
					if (j.exports) { const t = exportsTarget(j.exports, sub, conds); return t ? norm(root + "/" + t) : null; }
					const tgt = sub === "." ? (typeof j.module === "string" ? j.module : typeof j.main === "string" ? j.main : "index.js") : sub;
					const p = norm(root + "/" + tgt);
					for (const x of [p, p + ".js", p + "/index.js"]) if ((await ctx.statKind(x)) === S_IFREG) return x;
					return null;
				}
			}
			if (d === "/") break;
		}
		return null;
	}
	let missing = 0;
	const unresolved: string[] = [];
	const missingModule = (spec: string, from: string) => { if (unresolved.length < 20) unresolved.push(spec + " <- " + from); const n = `__missing/${missing++}.js`; code.set(n, `const e = new Error(${JSON.stringify(`Cannot find module '${spec}' imported from ${from}`)}); e.code = "ERR_MODULE_NOT_FOUND"; throw e;`); return n; };
	// Names: "node:x" (workerd's own module), "__knode/x" (a bridged builtin), "__cjs/<path>" (CommonJS), else an ESM factory.
	const shimName = (b: string) => (NATIVE.has(b) ? "node:" + b : `__knode/${b}`);
	/** The module name for an import of `spec` from `from`, loading (recursively) what it names. */
	async function link(spec: string, from: string): Promise<string> {
		const r = await resolve(spec, from).catch((e) => { if (unresolved.length < 20) unresolved.push("ERR " + spec + ": " + String(e?.stack ?? e).slice(0, 300)); return null; });
		if (!r) return missingModule(spec, from);
		if (r.startsWith("builtin:")) return shimName(r.slice(8));
		await load(r);
		const k = kinds.get(r)!;
		return k === "cjs" ? `__cjs${r}` : nameOf(r);
	}
	const loading = new Map<string, Promise<void>>();
	function load(p: string): Promise<void> { if (!loading.has(p)) loading.set(p, load1(p)); return loading.get(p)!; }
	async function load1(p: string) {
		const k = await format(p);
		kinds.set(p, k);
		const src = await ctx.readText(p);
		if (src === null) { code.set(nameOf(p), `throw new Error(${JSON.stringify(`Cannot read ${p}`)});`); return; }
		if (k === "json") { code.set(nameOf(p), `Object.defineProperty(exports, "__esModule", { value: true }); exports.default = ${src.trim() || "null"};`); return; }
		if (k === "cjs") { cjsNeeded.add(p); return; }
		const body0 = src.startsWith("#!") ? "//" + src : src;
		const key = ctx.statKey(p);
		const c = strip.get(p);
		let js: string;
		const isTs = /\.(ts|mts|cts)$/.test(p);
		// Specifiers come from the module as written (TS stripped), so the graph is known before it runs.
		const stripped = isTs ? transform(body0, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: true, filePath: p }).code : body0;
		const [imps] = parse(stripped);
		const kids: Promise<void>[] = [];
		for (const im of imps) {
			if (im.d === -2 || (im.d > -1 && im.n === undefined)) continue;
			const spec = im.n as string;
			kids.push(link(spec, p).then((n) => { dyn[p + "\0" + spec] = n; }));
		}
		await Promise.all(kids);
		if (c && c.key === key && key) js = c.out;
		else {
			// ESM -> an async factory: imports become awaited loads, so module bodies run inside the run (not at
			// isolate scope, where workerd forbids streams and timers) and can run again on the next attempt.
			js = transform(body0, { transforms: isTs ? ["typescript", "imports"] : ["imports"], disableESTransforms: true, keepUnusedImports: true, preserveDynamicImport: true, filePath: p }).code;
			js = stringExports(fixMultiExport(js));
			js = js.replace(/\brequire\((['"])([^'"\n]+)\1\)/g, (_m, _q, sp) => `(await __r(${JSON.stringify(sp)}))`).replace(/\bimport\.meta\b/g, "__knode_meta").replace(/\bimport\s*\(/g, "__knode_imp(");
			strip.set(p, { key, out: js });
		}
		code.set(nameOf(p), js);
	}
	const cjsNeeded = new Set<string>();
	return { stripCjs, unresolved, load, link, code, dyn, cjsNeeded, kinds, format, nameOf };
}
// Post-fix for sucrase's `export const a = 1, b = 2` (it emits `const a = 1; exports.a = a, b = 2;`).
/** `export { x as "module.exports" }` (an ES2022 string export name; @stylistic/eslint-plugin has it) comes out of sucrase as
 * `exports."module.exports" = x`, a SyntaxError in the dynamic worker: make it `exports["module.exports"] = x`. */
export function stringExports(js: string): string {
	return js.replace(/\bexports\.("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/g, "exports[$1]");
}

export function fixMultiExport(js: string): string {
	const re = /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g;
	let out = "", at = 0;
	for (;;) {
		const k = js.indexOf("; exports.", at);
		if (k < 0) break;
		const m = /^; exports\.([A-Za-z_$][\w$]*) = \1, /.exec(js.slice(k, k + 200));
		if (!m) { out += js.slice(at, k + 1); at = k + 1; continue; }
		// the declaration kind: the nearest `const|let|var NAME =` before
		const before = js.slice(Math.max(0, k - 20000), k);
		let kind = "const"; for (const mm of before.matchAll(re)) if (mm[2] === m[1]) kind = mm[1];
		// the rest of the statement, split at top-level commas
		let i = k + m[0].length, depth = 0, q: string | null = null, seg = i; const parts: string[] = [];
		for (; i < js.length; i++) {
			const c = js[i];
			if (q) { if (c === "\\") { i++; continue; } if (c === q) q = null; continue; }
			if (c === '"' || c === "'" || c === "`") { q = c; continue; }
			if ("([{".includes(c)) depth++; else if (")]}".includes(c)) depth--;
			else if (depth === 0 && (c === "," || c === ";")) { parts.push(js.slice(seg, i).trim()); seg = i + 1; if (c === ";") break; }
		}
		out += js.slice(at, k) + `; exports.${m[1]} = ${m[1]};` + parts.map((p) => { const n = /^([A-Za-z_$][\w$]*)/.exec(p)?.[1]; return ` ${kind} ${p}; exports.${n} = ${n};`; }).join("");
		at = i + 1;
	}
	return out + js.slice(at);
}
