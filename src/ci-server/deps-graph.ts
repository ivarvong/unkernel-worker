// SPDX-License-Identifier: MIT
// A static ES/CJS import graph over a checkout's JS/TS sources (the ingest index's code texts): for one entry script,
// every repo file it transitively imports, and whether it imports anything outside the repo (a bare specifier that is
// not a Node.js builtin). run.ts keys a task on its graph instead of the whole tree when the graph is exact, and attaches
// the node_modules overlay only to a task whose graph has an external import. Nothing here knows any repository.

/** Files the walker reads as code (and so leaves out of a narrow key when not imported). */
export const CODE_EXT = /\.(m?js|cjs|m?ts|cts|tsx|jsx)$/;
/** At most this many files per graph; a larger graph is reported inexact (the task keeps the whole-tree key). */
const MAX_GRAPH = 5000;
const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".json"];
const BUILTINS = new Set(["assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises", "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib"]);
/** Builtins through which a script can read files or run code the graph cannot see. */
const OPAQUE = new Set(["fs", "fs/promises", "child_process", "module", "worker_threads", "vm"]);

/** Static specifiers on code with every string literal replaced by '#<n>' (scan): import/export ... from 'x',
 * import 'x', import('x'), require('x'). A dynamic import or require of anything but a string literal makes the graph
 * inexact. Text inside comments, strings and templates is never an edge (a template is replaced by ``). */
const SPEC = /(?:\bimport\s*(?:[\w*{}\s,$]+?\s*from\s*)?|\bexport\s*[\w*{}\s,$]*?\s*from\s*)'#(\d+)'|\b(?:import|require)\s*\(\s*(?:'#(\d+)'\s*\)|([^'\s)]))/g;
/** Code with comments dropped, quoted strings as '#<n>' (their values in `strs`) and templates as ``. A regex literal
 * containing a quote can confuse it; that only adds or drops a string, which makes the graph inexact or wider. */
function scan(src: string): { code: string; strs: string[] } {
	const strs: string[] = [], out: string[] = [];
	for (let i = 0; i < src.length;) {
		const c = src[i]!, d = src[i + 1];
		if (c === "/" && d === "/") { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; }
		if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 2; out.push(" "); continue; }
		if (c === "'" || c === '"' || c === "`") {
			let j = i + 1, v = "";
			while (j < src.length && src[j] !== c) { if (src[j] === "\\") { v += src[j + 1] ?? ""; j += 2; continue; } if (c !== "`" && src[j] === "\n") break; v += src[j]; j++; }
			i = j + 1;
			if (c === "`") out.push("``"); else { out.push(`'#${strs.length}'`); strs.push(v); }
			continue;
		}
		out.push(c); i++;
	}
	return { code: out.join(""), strs };
}

export type Graph = {
	/** Repo paths the entry reaches (the entry included). */
	files: readonly string[];
	/** A bare, non-builtin specifier somewhere in the graph (needs node_modules). */
	external: boolean;
	/** Every edge resolved statically, no opaque builtin (fs, child_process, module, worker_threads, vm) and under
	 * MAX_GRAPH files: the graph is all the code the task can load. */
	exact: boolean;
	/** Why not exact (the first reason), or null. */
	why: string | null;
	/** Every import edge resolved (an opaque builtin other than `module` does not add imports): with external false, the
	 * task loads no package. A task that still needs one (a spawned script) fails; it never passes wrongly. */
	closed: boolean;
};

const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const norm = (p: string): string | null => { const o: string[] = []; for (const x of p.split("/")) { if (!x || x === ".") continue; if (x === "..") { if (!o.length) return null; o.pop(); } else o.push(x); } return o.join("/"); };

/** The repo file a relative specifier names (TS-style: exact, + extension, a .js spelled for a .ts, /index.*), or null. */
function resolveRel(from: string, spec: string, has: (p: string) => boolean): string | null {
	const base = norm(`${dirOf(from)}/${spec.split("?")[0]!}`);
	if (base === null) return null;
	const cands = [base, ...EXTS.map((e) => base + e), ...(/\.(m|c)?js$/.test(base) ? [base.replace(/\.(m|c)?js$/, (_, m: string | undefined) => `.${m ?? ""}ts`), base.replace(/\.js$/, ".tsx")] : []), ...EXTS.map((e) => `${base}/index${e}`)];
	return cands.find(has) ?? null;
}

/** One file's import edges: a static specifier, or null for a non-literal import()/require(). */
type Edges = readonly (string | null)[];
/** Edges per file, shared by every importGraph call over one checkout (a file is scanned once, not once per entry that
 * reaches it: 54 entries of one repo re-scanned the same sources for 1.06 s, local 2026-12-04). */
export type EdgeCache = Map<string, Edges | "unindexed">;
const edgesOf = (f: string, text: (p: string) => string | null, cache: EdgeCache): Edges | "unindexed" => {
	const hit = cache.get(f);
	if (hit !== undefined) return hit;
	const src = text(f);
	const out: Edges | "unindexed" = src === null ? "unindexed" : ((): Edges => { const { code, strs } = scan(src); return [...code.matchAll(SPEC)].map((m) => (m[3] !== undefined ? null : strs[Number(m[1] ?? m[2])]!)); })();
	cache.set(f, out);
	return out;
};

/** The import graph of `entry`. `text(p)` is a code file's source (null: not kept, so the graph is inexact if reached).
 * `cache`: pass one EdgeCache for all entries of a checkout (same `text`), so each file is scanned once. */
export function importGraph(entry: string, has: (p: string) => boolean, text: (p: string) => string | null, cache: EdgeCache = new Map()): Graph {
	const seen = new Set<string>([entry]), todo = [entry];
	let external = false, why: string | null = null, closed = true;
	const inexact = (w: string, opaque = false) => { why ??= w; if (!opaque) closed = false; };
	while (todo.length) {
		const f = todo.pop()!;
		if (f.endsWith(".json")) continue;
		const edges = edgesOf(f, text, cache);
		if (edges === "unindexed") { inexact(`${f}: source not indexed`); continue; }
		for (const spec of edges) {
			if (spec === null) { inexact(`${f}: non-literal import()/require()`); continue; }
			if (spec.startsWith(".") || spec.startsWith("/")) {
				const p = spec.startsWith("/") ? null : resolveRel(f, spec, has);
				if (p === null) { inexact(`${f}: unresolved ${spec.slice(0, 100)}`); continue; }
				if (!seen.has(p)) { if (seen.size >= MAX_GRAPH) { inexact(`over ${MAX_GRAPH} files`); continue; } seen.add(p); todo.push(p); }
				continue;
			}
			const bare = spec.startsWith("node:") ? spec.slice(5) : spec;
			if (spec.startsWith("node:") || BUILTINS.has(bare)) { if (OPAQUE.has(bare)) inexact(`${f}: imports ${spec}`, bare !== "module"); continue; }
			external = true;
		}
	}
	return { files: [...seen].sort(), external, exact: why === null, why, closed };
}
