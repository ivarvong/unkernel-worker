// Host-side npm lockfile materializer.
//
// `npm ci` inside the interpreted guest is CPU-bound (prod: hit the DO CPU limit at 370 s). A
// package-lock.json v2/v3 is fully resolved, so the Worker can do the install itself at host speed:
// fetch each `resolved` tarball, verify `integrity`, gunzip + untar, lay files out at the lockfile
// path (`packages["node_modules/a/node_modules/b"]`), drop optional packages for other platforms,
// create `.bin` symlinks, and emit the whole tree as ONE deterministic tar stream.
//
// Workers-compatible: only fetch, Web Streams, SubtleCrypto. No node: APIs.
//
// Bounds (all fail closed: on any error `materialize` rejects and the caller must discard the output):
// - compressed tarball bytes buffered at once <= opts.bufferBytes (default 16 MiB); a single tarball
//   larger than that is allowed only when nothing else is buffered, and never above maxTarballBytes
//   (default 64 MiB). Decompressed content is streamed through, never buffered.
// - concurrent fetches <= opts.concurrency (default 8); each attempt times out after
//   opts.fetchTimeoutMs (default 60 000 ms) of no progress; 3 attempts, 250/1000 ms backoff,
//   retry only on network error / 5xx / 429.
// - package.json captured per package for install-script detection <= 4 MiB (larger: reported, not parsed).
//
// Not done here (by design): install scripts (preinstall/install/postinstall, implicit node-gyp) are
// NOT run; every package that has one is listed in the report so the CI server can run them in the
// guest. Not supported (fails closed): git/file/remote-non-tarball deps without integrity.

export type Libc = "glibc" | "musl";
export type Platform = { readonly os: string; readonly cpu: string; readonly libc: Libc };

type StrMap = Readonly<Record<string, string>>;
type LockEntry = {
	readonly name?: string;
	readonly version?: string;
	readonly resolved?: string;
	readonly integrity?: string;
	readonly link?: boolean;
	readonly dev?: boolean;
	readonly optional?: boolean;
	readonly devOptional?: boolean;
	readonly hasInstallScript?: boolean;
	readonly bin?: string | StrMap;
	readonly os?: string | readonly string[];
	readonly cpu?: string | readonly string[];
	readonly libc?: string | readonly string[];
	readonly dependencies?: StrMap;
	readonly optionalDependencies?: StrMap;
	readonly peerDependencies?: StrMap;
	readonly devDependencies?: StrMap;
};
type Lockfile = { readonly lockfileVersion: number; readonly packages: Readonly<Record<string, LockEntry>> };

export type Skip = { readonly path: string; readonly reason: "platform" | "optional-only-of-skipped" | "omit-dev" };
export type Tarball = { readonly path: string; readonly name: string; readonly resolved: string; readonly integrity: string; readonly bin: StrMap };
export type Link = { readonly path: string; readonly target: string };
export type BinLink = { readonly path: string; readonly target: string };
export type Plan = {
	readonly tarballs: readonly Tarball[];
	readonly links: readonly Link[];
	readonly bins: readonly BinLink[];
	readonly binConflicts: readonly string[];
	readonly skipped: readonly Skip[];
};

export type InstallScript = {
	readonly path: string;
	readonly name: string;
	readonly lockHasInstallScript: boolean;
	readonly scripts: Readonly<Partial<Record<"preinstall" | "install" | "postinstall", string>>>;
};

export type Report = {
	readonly lockfilePackages: number;
	readonly tarballs: number;
	readonly links: number;
	readonly bins: number;
	readonly skipped: readonly Skip[];
	readonly binConflicts: readonly string[];
	readonly files: number;
	readonly bytesIn: number; // compressed tarball bytes fetched
	readonly bytesUnpacked: number; // file content bytes written
	readonly bytesOut: number; // tar stream bytes written
	readonly peakBufferedBytes: number; // max compressed bytes held at once
	readonly installScripts: readonly InstallScript[];
	readonly warnings: readonly string[];
};

export type Options = {
	readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
	readonly omitDev?: boolean;
	readonly concurrency?: number;
	readonly bufferBytes?: number;
	readonly maxTarballBytes?: number;
	readonly fetchTimeoutMs?: number;
};

export const MATERIALIZER_VERSION = "1";
const MiB = 1024 * 1024;

// ---------- planning (pure) ----------

const list = (v: string | readonly string[] | undefined): readonly string[] | null => (v === undefined ? null : typeof v === "string" ? [v] : v);

// Same semantics as npm-install-checks checkList: positives must match; "!x" excludes x.
export const checkList = (value: string, wanted: readonly string[]): boolean => {
	if (wanted.length === 1 && wanted[0] === "any") return true;
	const negs = wanted.filter((w) => w.startsWith("!"));
	if (negs.some((w) => w.slice(1) === value)) return false;
	return wanted.some((w) => w === value) || negs.length === wanted.length;
};

export const platformOk = (e: LockEntry, p: Platform): boolean => {
	const os = list(e.os), cpu = list(e.cpu), libc = list(e.libc);
	return (os === null || checkList(p.os, os)) && (cpu === null || checkList(p.cpu, cpu)) && (libc === null || p.os !== "linux" || checkList(p.libc, libc));
};

const nameFromPath = (path: string): string => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
const parentOf = (path: string): string => {
	const i = path.lastIndexOf("/node_modules/");
	return i < 0 ? "" : path.slice(0, i);
};
const isInstalled = (path: string): boolean => path.startsWith("node_modules/") || path.includes("/node_modules/");
const joinPath = (...parts: readonly string[]): string => parts.filter((p) => p !== "").join("/");

const normBin = (rel: string): string => rel.split("/").filter((s) => s !== "" && s !== ".").join("/");
const binMap = (name: string, bin: LockEntry["bin"]): StrMap => {
	if (bin === undefined) return {};
	const m: Record<string, string> = typeof bin === "string" ? { [name.slice(name.lastIndexOf("/") + 1)]: bin } : { ...bin };
	return Object.fromEntries(Object.entries(m).map(([k, v]) => [k.slice(k.lastIndexOf("/") + 1), normBin(v)]));
};

// Node resolution over lockfile paths: from `from`, look in from/node_modules/name, then each ancestor.
const resolveDep = (pkgs: Lockfile["packages"], from: string, name: string): string | null => {
	for (let at: string | null = from; at !== null; at = at === "" ? null : parentOf(at)) {
		const cand = joinPath(at, "node_modules", name);
		if (pkgs[cand] !== undefined) return cand;
	}
	return null;
};

const edges = (path: string, e: LockEntry): readonly string[] => [
	...Object.keys(e.dependencies ?? {}),
	...Object.keys(e.optionalDependencies ?? {}),
	...Object.keys(e.peerDependencies ?? {}),
	...(isInstalled(path) ? [] : Object.keys(e.devDependencies ?? {})),
];

const reach = (pkgs: Lockfile["packages"], roots: readonly string[], blocked: ReadonlySet<string>): Set<string> => {
	const seen = new Set<string>();
	const stack = roots.filter((r) => !blocked.has(r));
	while (stack.length > 0) {
		const at = stack.pop() ?? "";
		if (seen.has(at)) continue;
		seen.add(at);
		const e = pkgs[at];
		if (e === undefined) continue;
		// a link node resolves its deps from its target folder
		const from = e.link === true && e.resolved !== undefined ? e.resolved : at;
		if (from !== at) stack.push(from);
		for (const dep of edges(from, pkgs[from] ?? e)) {
			const r = resolveDep(pkgs, from, dep);
			if (r !== null && !blocked.has(r) && !seen.has(r)) stack.push(r);
		}
	}
	return seen;
};

export const parseLockfile = (text: string): Lockfile => {
	const j: unknown = JSON.parse(text);
	if (typeof j !== "object" || j === null || !("lockfileVersion" in j) || !("packages" in j)) throw new Error("lockfile: missing lockfileVersion/packages (need v2 or v3)");
	const v = j.lockfileVersion;
	if (v !== 2 && v !== 3) throw new Error(`lockfile: unsupported lockfileVersion ${String(v)} (need 2 or 3)`);
	const packages = j.packages;
	if (typeof packages !== "object" || packages === null) throw new Error("lockfile: packages is not an object");
	return { lockfileVersion: v, packages: packages as Lockfile["packages"] };
};

export const plan = (lock: Lockfile, p: Platform, opts: { readonly omitDev?: boolean } = {}): Plan => {
	const pkgs = lock.packages;
	const paths = Object.keys(pkgs).sort();
	const skipped: Skip[] = [];
	const blocked = new Set<string>();
	for (const path of paths) {
		const e = pkgs[path] ?? {};
		if (!isInstalled(path) || platformOk(e, p)) continue;
		if (e.optional !== true) throw new Error(`EBADPLATFORM: ${path} requires os=${String(e.os)} cpu=${String(e.cpu)} libc=${String(e.libc)} and is not optional`);
		blocked.add(path);
		skipped.push({ path, reason: "platform" });
	}
	// Drop what is reachable only through a skipped optional package (npm's optional failure set).
	const roots = paths.filter((x) => !isInstalled(x) || pkgs[x]?.link === true);
	const all = reach(pkgs, roots, new Set());
	const kept = reach(pkgs, roots, blocked);
	for (const path of paths) if (isInstalled(path) && all.has(path) && !kept.has(path) && !blocked.has(path)) {
		blocked.add(path);
		skipped.push({ path, reason: "optional-only-of-skipped" });
	}
	if (opts.omitDev === true) for (const path of paths) if (isInstalled(path) && pkgs[path]?.dev === true && !blocked.has(path)) {
		blocked.add(path);
		skipped.push({ path, reason: "omit-dev" });
	}

	const tarballs: Tarball[] = [];
	const links: Link[] = [];
	const bins: BinLink[] = [];
	const binConflicts: string[] = [];
	const binSeen = new Set<string>();
	for (const path of paths) {
		const e = pkgs[path] ?? {};
		if (!isInstalled(path) || blocked.has(path)) continue;
		const name = e.name ?? nameFromPath(path);
		const isLink = e.link === true;
		if (isLink && e.resolved === undefined) throw new Error(`${path}: link without resolved`);
		if (isLink && e.resolved !== undefined) links.push({ path, target: relative(parentDir(path), e.resolved) });
		const bin = binMap(name, isLink && e.resolved !== undefined ? pkgs[e.resolved]?.bin : e.bin);
		if (!isLink) {
			if (e.resolved === undefined || e.integrity === undefined) throw new Error(`${path}: missing resolved/integrity (git/file deps are not supported)`);
			if (!e.resolved.startsWith("https://")) throw new Error(`${path}: unsupported resolved ${e.resolved}`);
			tarballs.push({ path, name, resolved: e.resolved, integrity: e.integrity, bin });
		}
		const binDir = joinPath(parentOf(path), "node_modules", ".bin");
		for (const [b, rel] of Object.entries(bin).sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))) {
			const at = `${binDir}/${b}`;
			if (binSeen.has(at)) { binConflicts.push(`${at} (also from ${path})`); continue; }
			binSeen.add(at);
			bins.push({ path: at, target: `../${nameFromPath(path)}/${rel}` }); // folder name: aliases (npm:x@v) differ from `name`
		}
	}
	bins.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { tarballs, links, bins, binConflicts, skipped };
};

const parentDir = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const relative = (fromDir: string, to: string): string => {
	const a = fromDir === "" ? [] : fromDir.split("/"), b = to.split("/");
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/") || ".";
};

export const cacheKey = async (lockBytes: Uint8Array, p: Platform, omitDev = false): Promise<string> => {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", lockBytes));
	const hex = Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
	return `npm-materialize/v${MATERIALIZER_VERSION}/${hex}/${p.os}-${p.cpu}-${p.libc}${omitDev ? "-prod" : ""}`;
};

// ---------- integrity ----------

const ALGS = { sha512: "SHA-512", sha384: "SHA-384", sha256: "SHA-256", sha1: "SHA-1" } as const;
type Alg = keyof typeof ALGS;
const isAlg = (s: string): s is Alg => s in ALGS;

const b64 = (u: Uint8Array): string => {
	let s = "";
	for (const x of u) s += String.fromCharCode(x);
	return btoa(s);
};

export const verifyIntegrity = async (bytes: Uint8Array, sri: string): Promise<boolean> => {
	const parsed = sri.trim().split(/\s+/).map((t) => {
		const i = t.indexOf("-");
		const alg = t.slice(0, i);
		return isAlg(alg) ? { alg, want: t.slice(i + 1).replace(/\?.*$/, "") } : null;
	}).filter((x) => x !== null);
	const order: readonly Alg[] = ["sha512", "sha384", "sha256", "sha1"];
	const best = order.find((a) => parsed.some((x) => x.alg === a));
	if (best === undefined) return false;
	const got = b64(new Uint8Array(await crypto.subtle.digest(ALGS[best], bytes)));
	return parsed.some((x) => x.alg === best && x.want === got);
};

// ---------- tar read ----------

class ByteReader {
	private buf: Uint8Array = new Uint8Array(0);
	private off = 0;
	private readonly r: ReadableStreamDefaultReader<Uint8Array>;
	constructor(r: ReadableStreamDefaultReader<Uint8Array>) { this.r = r; }
	private async fill(): Promise<boolean> {
		for (;;) {
			const { done, value } = await this.r.read();
			if (done) return false;
			if (value.length > 0) { this.buf = value; this.off = 0; return true; }
		}
	}
	// null on clean EOF before any byte; throws on truncation
	async exact(n: number): Promise<Uint8Array | null> {
		const out = new Uint8Array(n);
		let got = 0;
		while (got < n) {
			if (this.off >= this.buf.length && !(await this.fill())) {
				if (got === 0) return null;
				throw new Error("tar: truncated");
			}
			const take = Math.min(n - got, this.buf.length - this.off);
			out.set(this.buf.subarray(this.off, this.off + take), got);
			got += take;
			this.off += take;
		}
		return out;
	}
	async *chunks(n: number): AsyncGenerator<Uint8Array> {
		let left = n;
		while (left > 0) {
			if (this.off >= this.buf.length && !(await this.fill())) throw new Error("tar: truncated");
			const take = Math.min(left, this.buf.length - this.off);
			yield this.buf.subarray(this.off, this.off + take);
			this.off += take;
			left -= take;
		}
	}
	async skip(n: number): Promise<void> {
		for await (const _ of this.chunks(n)) void _;
	}
}

const dec = new TextDecoder();
const enc = new TextEncoder();
const cstr = (b: Uint8Array): string => {
	const z = b.indexOf(0);
	return dec.decode(z < 0 ? b : b.subarray(0, z));
};
const octal = (b: Uint8Array): number => {
	const first = b[0] ?? 0;
	if ((first & 0x80) !== 0) { // base-256
		let v = first & 0x7f;
		for (const x of b.subarray(1)) v = v * 256 + x;
		return v;
	}
	const s = cstr(b).trim();
	return s === "" ? 0 : parseInt(s, 8);
};
const parsePax = (b: Uint8Array): Map<string, string> => {
	const m = new Map<string, string>();
	let i = 0;
	while (i < b.length) {
		const sp = b.indexOf(0x20, i);
		if (sp < 0) break;
		const len = parseInt(dec.decode(b.subarray(i, sp)), 10);
		if (!(len > 0)) break;
		const rec = dec.decode(b.subarray(sp + 1, i + len - 1));
		const eq = rec.indexOf("=");
		if (eq > 0) m.set(rec.slice(0, eq), rec.slice(eq + 1));
		i += len;
	}
	return m;
};
const pad = (n: number): number => (512 - (n % 512)) % 512;

export type TarEntry = { readonly path: string; readonly type: string; readonly mode: number; readonly size: number; readonly linkpath: string };

// Streams entries; `onEntry` must consume exactly `size` bytes of `body` or none (rest is skipped).
export const readTar = async (stream: ReadableStream<Uint8Array>, onEntry: (e: TarEntry, body: AsyncGenerator<Uint8Array>) => Promise<void>): Promise<void> => {
	const r = new ByteReader(stream.getReader());
	let pax = new Map<string, string>();
	let longName: string | null = null, longLink: string | null = null;
	for (;;) {
		const h = await r.exact(512);
		if (h === null || h.every((x) => x === 0)) return;
		const type = String.fromCharCode(h[156] ?? 0);
		const size = pax.has("size") ? Number(pax.get("size")) : octal(h.subarray(124, 136));
		if (type === "x" || type === "g" || type === "L" || type === "K") {
			if (size > 4 * MiB) throw new Error("tar: oversize meta header");
			const body = (await r.exact(size + pad(size))) ?? new Uint8Array(0);
			const data = body.subarray(0, size);
			if (type === "x") pax = parsePax(data);
			if (type === "L") longName = cstr(data);
			if (type === "K") longLink = cstr(data);
			continue;
		}
		const prefix = dec.decode(h.subarray(257, 263)).startsWith("ustar") ? cstr(h.subarray(345, 500)) : "";
		const name = cstr(h.subarray(0, 100));
		const path = pax.get("path") ?? longName ?? (prefix !== "" ? `${prefix}/${name}` : name);
		const linkpath = pax.get("linkpath") ?? longLink ?? cstr(h.subarray(157, 257));
		pax = new Map(); longName = null; longLink = null;
		const hasBody = type === "0" || type === "\0" || type === "7";
		const n = hasBody ? size : (type === "1" || type === "2" || type === "5" ? 0 : size);
		let consumed = false;
		const gen = r.chunks(n);
		const body = (async function* () { consumed = true; yield* gen; })();
		await onEntry({ path, type: type === "\0" ? "0" : type, mode: octal(h.subarray(100, 108)), size: n, linkpath }, body);
		if (!consumed) await r.skip(n);
		await r.skip(pad(n));
	}
};

// ---------- tar write (deterministic: uid/gid 0, mtime 0, fixed pax name) ----------

export class TarWriter {
	bytes = 0;
	private readonly w: WritableStreamDefaultWriter<Uint8Array>;
	/** Every entry's mtime (s since the epoch); 0 for the deterministic dependency trees. */
	private readonly mtime: number;
	constructor(w: WritableStreamDefaultWriter<Uint8Array>, mtime = 0) { this.w = w; this.mtime = mtime; }
	private async put(b: Uint8Array): Promise<void> {
		this.bytes += b.length;
		await this.w.write(b);
	}
	private header(name: string, mode: number, size: number, type: string, link: string): Uint8Array {
		const h = new Uint8Array(512);
		const field = (off: number, len: number, s: string) => h.set(enc.encode(s).subarray(0, len), off);
		const oct = (off: number, len: number, v: number) => field(off, len, v.toString(8).padStart(len - 1, "0") + "\0");
		field(0, 100, name);
		oct(100, 8, mode);
		oct(108, 8, 0);
		oct(116, 8, 0);
		oct(124, 12, size);
		oct(136, 12, this.mtime);
		field(148, 8, "        ");
		field(156, 1, type);
		field(157, 100, link);
		field(257, 8, "ustar\u000000");
		let sum = 0;
		for (const x of h) sum += x;
		field(148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
		return h;
	}
	private async entry(path: string, mode: number, size: number, type: string, link: string): Promise<void> {
		const recs: string[] = [];
		if (enc.encode(path).length > 100) recs.push(`path=${path}\n`);
		if (enc.encode(link).length > 100) recs.push(`linkpath=${link}\n`);
		if (recs.length > 0) {
			const body = enc.encode(recs.map((r) => {
				const rb = enc.encode(r).length + 1; // record = "<len> <r>", len counts its own digits
				let len = rb + 1;
				while (String(len).length + rb !== len) len = String(len).length + rb;
				return `${len} ${r}`;
			}).join(""));
			await this.put(this.header("././@PaxHeader", 0o644, body.length, "x", ""));
			await this.put(body);
			await this.put(new Uint8Array(pad(body.length)));
		}
		await this.put(this.header(path.slice(0, 100), mode, size, type, link.slice(0, 100)));
	}
	async dir(path: string): Promise<void> {
		await this.entry(`${path}/`, 0o755, 0, "5", "");
	}
	async symlink(path: string, target: string): Promise<void> {
		await this.entry(path, 0o777, 0, "2", target);
	}
	async file(path: string, mode: number, size: number, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void> {
		await this.entry(path, mode, size, "0", "");
		let n = 0;
		for await (const c of body) { n += c.length; await this.put(c); }
		if (n !== size) throw new Error(`tar: ${path} wrote ${n} of ${size}`);
		await this.put(new Uint8Array(pad(size)));
	}
	async end(): Promise<void> {
		await this.put(new Uint8Array(1024));
	}
}

// ---------- fetch with ordered byte budget ----------

// Reservations are granted strictly in tarball order, so the head-of-line tarball can never be
// starved by later ones (no deadlock), and an oversize tarball gets the budget once it is alone.
class OrderedBudget {
	used = 0;
	peak = 0;
	private next = 0;
	private readonly waiters = new Map<number, () => void>();
	private readonly limit: number;
	constructor(limit: number) { this.limit = limit; }
	async acquire(idx: number, n: number): Promise<void> {
		while (!(idx === this.next && (this.used === 0 || this.used + n <= this.limit))) await new Promise<void>((res) => this.waiters.set(idx, res));
		this.used += n;
		this.peak = Math.max(this.peak, this.used);
		this.next++;
		this.wake();
	}
	release(n: number): void {
		this.used -= n;
		this.wake();
	}
	private wake(): void {
		const w = this.waiters.get(this.next);
		if (w !== undefined) { this.waiters.delete(this.next); w(); }
	}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const retryable = (s: number) => s === 429 || s >= 500;

type Fetched = { readonly bytes: Uint8Array; readonly reserved: number };

const fetchTarball = async (t: Tarball, idx: number, budget: OrderedBudget, o: Required<Pick<Options, "maxTarballBytes" | "fetchTimeoutMs">> & { readonly fetch: NonNullable<Options["fetch"]> }): Promise<Fetched> => {
	let reserved = -1;
	let lastErr: unknown = null;
	try {
		for (const backoff of [0, 250, 1000]) {
			await sleep(backoff);
			const ac = new AbortController();
			let timer = setTimeout(() => ac.abort(new Error(`timeout ${o.fetchTimeoutMs} ms`)), o.fetchTimeoutMs);
			try {
				const res = await o.fetch(t.resolved, { signal: ac.signal });
				if (!res.ok || res.body === null) {
					await res.body?.cancel();
					lastErr = new Error(`${t.resolved}: HTTP ${res.status}`);
					if (retryable(res.status)) continue;
					throw lastErr;
				}
				const len = Number(res.headers.get("content-length") ?? NaN);
				const want = Number.isFinite(len) ? len : o.maxTarballBytes;
				if (want > o.maxTarballBytes) throw new Error(`${t.path}: tarball ${want} B > maxTarballBytes ${o.maxTarballBytes}`);
				if (reserved < 0) {
					clearTimeout(timer);
					await budget.acquire(idx, want);
					reserved = want;
					timer = setTimeout(() => ac.abort(new Error(`timeout ${o.fetchTimeoutMs} ms`)), o.fetchTimeoutMs);
				}
				const out = new Uint8Array(reserved);
				let n = 0;
				const rd = res.body.getReader();
				for (;;) {
					const { done, value } = await rd.read();
					if (done) break;
					if (n + value.length > reserved) throw new Error(`${t.path}: body exceeds ${reserved} B`);
					out.set(value, n);
					n += value.length;
					clearTimeout(timer);
					timer = setTimeout(() => ac.abort(new Error(`timeout ${o.fetchTimeoutMs} ms`)), o.fetchTimeoutMs);
				}
				const bytes = out.subarray(0, n);
				if (!(await verifyIntegrity(bytes, t.integrity))) throw new Error(`EINTEGRITY: ${t.path} ${t.resolved}`);
				return { bytes, reserved };
			} catch (e) {
				lastErr = e;
				const msg = e instanceof Error ? e.message : String(e);
				if (/EINTEGRITY|maxTarballBytes|exceeds|HTTP 4/.test(msg)) throw e;
			} finally {
				clearTimeout(timer);
			}
		}
		throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
	} catch (e) {
		if (reserved >= 0) budget.release(reserved);
		throw e;
	}
};

// ---------- materialize ----------

const safeRel = (p: string): string | null => {
	const parts = p.split("/").filter((s) => s !== "" && s !== ".");
	return parts.length === 0 || parts.some((s) => s === "..") || p.startsWith("/") ? null : parts.join("/");
};

const SCRIPT_KEYS = ["preinstall", "install", "postinstall"] as const;

const installScriptsOf = (pkgJson: string | null, hasBindingGyp: boolean): InstallScript["scripts"] => {
	const scripts: Partial<Record<(typeof SCRIPT_KEYS)[number], string>> = {};
	if (pkgJson !== null) {
		const j: unknown = JSON.parse(pkgJson);
		const s = typeof j === "object" && j !== null && "scripts" in j ? j.scripts : null;
		if (typeof s === "object" && s !== null) for (const k of SCRIPT_KEYS) {
			const v: unknown = (s as Record<string, unknown>)[k];
			if (typeof v === "string") scripts[k] = v;
		}
	}
	// npm (read-package-json / @npmcli/run-script) adds an implicit install when binding.gyp exists
	if (hasBindingGyp && scripts.install === undefined && scripts.preinstall === undefined) scripts.install = "node-gyp rebuild";
	return scripts;
};

export const materialize = async (lockText: string, platform: Platform, out: WritableStreamDefaultWriter<Uint8Array>, opts: Options = {}): Promise<Report> => {
	const lock = parseLockfile(lockText);
	const p = plan(lock, platform, { omitDev: opts.omitDev ?? false });
	const o = {
		fetch: opts.fetch ?? ((u: string, i: RequestInit) => fetch(u, i)),
		maxTarballBytes: opts.maxTarballBytes ?? 64 * MiB,
		fetchTimeoutMs: opts.fetchTimeoutMs ?? 60_000,
	};
	const concurrency = Math.max(1, opts.concurrency ?? 8);
	const budget = new OrderedBudget(opts.bufferBytes ?? 16 * MiB);
	const tw = new TarWriter(out);
	const warnings: string[] = [];
	const installScripts: InstallScript[] = [];
	let files = 0, bytesIn = 0, bytesUnpacked = 0;

	const inflight = new Map<number, Promise<Fetched>>();
	const start = (i: number) => {
		const t = p.tarballs[i];
		if (t === undefined || inflight.has(i)) return;
		const pr = fetchTarball(t, i, budget, o);
		pr.catch(() => {}); // observed when awaited in order
		inflight.set(i, pr);
	};

	const dirs = new Set<string>();
	const ensureDir = async (d: string): Promise<void> => {
		if (d === "" || dirs.has(d)) return;
		await ensureDir(parentDir(d));
		dirs.add(d);
		await tw.dir(d);
	};

	try {
		for (let i = 0; i < p.tarballs.length; i++) {
			for (let k = i; k < i + concurrency; k++) start(k);
			const t = p.tarballs[i];
			const pr = inflight.get(i);
			if (t === undefined || pr === undefined) throw new Error("materialize: internal");
			const f = await pr;
			inflight.delete(i);
			bytesIn += f.bytes.length;
			try {
				await ensureDir(t.path);
				const isGz = f.bytes[0] === 0x1f && f.bytes[1] === 0x8b;
				const bytes = f.bytes; // no copy (Blob would duplicate the buffer)
				const raw = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
				const stream = isGz ? raw.pipeThrough(new DecompressionStream("gzip")) : raw;
				const binTargets = new Set(Object.values(t.bin));
				const sawIgnores = new Set<string>();
				let pkgJson: string | null = null, bindingGyp = false;
				await readTar(stream, async (e, body) => {
					if (e.type !== "0" && e.type !== "7") return; // pacote: dirs implicit, links dropped
					const stripped = e.path.slice(e.path.indexOf("/") + 1);
					const rel0 = e.path.includes("/") ? safeRel(stripped) : null;
					if (rel0 === null) { warnings.push(`${t.path}: skipped entry ${e.path}`); return; }
					// pacote: .gitignore becomes .npmignore unless a .npmignore was already seen
					const base = rel0.slice(rel0.lastIndexOf("/") + 1);
					if (base === ".npmignore") sawIgnores.add(rel0);
					const ni = rel0.replace(/\.gitignore$/, ".npmignore");
					if (base === ".gitignore" && sawIgnores.has(ni)) return;
					const rel = base === ".gitignore" ? ni : rel0;
					const exe = binTargets.has(rel) ? 0o111 : 0;
					const mode = (((e.mode | 0o666) & ~0o022) | exe | 0o600) & 0o7777;
					const full = `${t.path}/${rel}`;
					await ensureDir(parentDir(full));
					const capture = rel === "package.json" && e.size <= 4 * MiB;
					if (rel === "binding.gyp") bindingGyp = true;
					const parts: Uint8Array[] = [];
					const tee = async function* () {
						for await (const c of body) { if (capture) parts.push(c.slice()); yield c; }
					};
					await tw.file(full, mode, e.size, tee());
					if (capture) pkgJson = dec.decode(await new Blob(parts).arrayBuffer());
					files++;
					bytesUnpacked += e.size;
				});
				const entry = lock.packages[t.path];
				const scripts = installScriptsOf(pkgJson, bindingGyp);
				const lockFlag = entry?.hasInstallScript === true;
				if (Object.keys(scripts).length > 0 || lockFlag) installScripts.push({ path: t.path, name: t.name, lockHasInstallScript: lockFlag, scripts });
				if (pkgJson === null) warnings.push(`${t.path}: no package.json captured`);
			} finally {
				budget.release(f.reserved);
			}
		}
		for (const l of p.links) { await ensureDir(parentDir(l.path)); await tw.symlink(l.path, l.target); }
		for (const b of p.bins) { await ensureDir(parentDir(b.path)); await tw.symlink(b.path, b.target); }
		await tw.end();
	} finally {
		for (const pr of inflight.values()) void pr.then((f) => budget.release(f.reserved), () => {});
	}
	return {
		lockfilePackages: Object.keys(lock.packages).length,
		tarballs: p.tarballs.length,
		links: p.links.length,
		bins: p.bins.length,
		skipped: p.skipped,
		binConflicts: p.binConflicts,
		files,
		bytesIn,
		bytesUnpacked,
		bytesOut: tw.bytes,
		peakBufferedBytes: budget.peak,
		installScripts,
		warnings,
	};
};
