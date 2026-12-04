// SPDX-License-Identifier: MIT
// knode runtime (nodeperf M1): loaded as rt.js into a dynamic worker (Worker Loader, no bindings, no network).
// A run is a pure function of its input: the guest file system as far as it has been fetched (inp.fs), the
// module sources the loader was given (mods), argv, env and cwd. A synchronous fs call that needs something
// not fetched yet records a miss and throws; the host fetches every miss from the guest and runs again in a
// fresh context. Effects (stdout, stderr, writes, mkdir, unlink) are only recorded; the host applies them in
// the guest, in order, after the run that finished without a miss.
import { WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import { makeNodeTest } from "./node-test.js";
import pathMod from "node:path";
import * as util from "node:util";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import * as assertMod from "node:assert";
import * as urlMod from "node:url";
import * as sdMod from "node:string_decoder";
import * as cryptoMod from "node:crypto";
import * as streamMod from "node:stream";
import * as zlibMod from "node:zlib";
import * as assertStrictMod from "node:assert/strict";
import * as streamPromisesMod from "node:stream/promises";
import * as qsMod from "node:querystring";
import * as perfMod from "node:perf_hooks";
import * as dcMod from "node:diagnostics_channel";
import * as ahMod from "node:async_hooks";
import * as dnsMod from "node:dns";
import * as punyMod from "node:punycode";
import * as streamWebMod from "node:stream/web";
const NATIVE = { path: pathMod, "path/posix": pathMod.posix ?? pathMod, util, buffer: { Buffer }, events: EventEmitter, assert: assertMod, "assert/strict": assertStrictMod, url: urlMod, string_decoder: sdMod, crypto: cryptoMod, stream: streamMod, "stream/promises": streamPromisesMod, "stream/web": streamWebMod, zlib: zlibMod, querystring: qsMod, perf_hooks: perfMod, diagnostics_channel: dcMod, async_hooks: ahMod, dns: dnsMod, punycode: punyMod };
const nsDefault = (m) => (m && m.default !== undefined ? m.default : m);

const path = pathMod.posix ?? pathMod;
const RT = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis), setInterval: globalThis.setInterval.bind(globalThis), clearInterval: globalThis.clearInterval.bind(globalThis) };
class Miss extends Error { constructor(m) { super("knode: not fetched yet: " + m.op + " " + m.path); this.knodeMiss = true; } }
class Exit { constructor(code) { this.code = code; } }
const ERR = { ENOENT: [-2, "no such file or directory"], EACCES: [-13, "permission denied"], EEXIST: [-17, "file already exists"], ENOTDIR: [-20, "not a directory"], EISDIR: [-21, "illegal operation on a directory"], EINVAL: [-22, "invalid argument"], ENOTEMPTY: [-39, "directory not empty"], ELOOP: [-40, "too many symbolic links encountered"], EPERM: [-1, "operation not permitted"], EIO: [-5, "i/o error"], EBADF: [-9, "bad file descriptor"] };
function fsErr(code, syscall, p) {
	const [errno, text] = ERR[code] ?? [-5, code.toLowerCase()];
	const e = new Error(`${code}: ${text}, ${syscall} '${p}'`);
	return Object.assign(e, { errno, code, syscall, path: p });
}
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;
class Stats {
	constructor(a) {
		const [mode, size, mtime, ino, nlink, uid, gid, atime, ctime, blocks, dev] = a;
		Object.assign(this, { dev, mode, nlink, uid, gid, rdev: 0, blksize: 4096, ino, size, blocks, atimeMs: atime * 1000, mtimeMs: mtime * 1000, ctimeMs: ctime * 1000, birthtimeMs: ctime * 1000 });
		this.atime = new Date(this.atimeMs); this.mtime = new Date(this.mtimeMs); this.ctime = new Date(this.ctimeMs); this.birthtime = new Date(this.birthtimeMs);
	}
	isFile() { return (this.mode & S_IFMT) === S_IFREG; }
	isDirectory() { return (this.mode & S_IFMT) === S_IFDIR; }
	isSymbolicLink() { return (this.mode & S_IFMT) === S_IFLNK; }
	isFIFO() { return false; } isSocket() { return false; } isBlockDevice() { return false; } isCharacterDevice() { return (this.mode & S_IFMT) === 0o020000; }
}
class Dirent {
	constructor(name, ty, parent) { this.name = name; this.parentPath = parent; this.path = parent; this._t = ty; }
	isFile() { return this._t === "f"; } isDirectory() { return this._t === "d"; } isSymbolicLink() { return this._t === "l"; }
	isFIFO() { return false; } isSocket() { return false; } isBlockDevice() { return false; } isCharacterDevice() { return false; }
}

function execute(mods, inp, esmMods = {}) {
	const T0r = performance.now();
	const misses = new Map(), effects = [], overlay = new Map(), removed = new Set(), newDirs = new Set();
	const fds = new Map(); let nextFd = 20;
	let cwd = inp.cwd;
	const abs = (p) => path.resolve(cwd, String(p instanceof URL ? urlMod.fileURLToPath(p) : p));
	let epoch = 0; // sync spawns completed: reads after the k-th one go to layer k (the guest may have changed)
	// Everything after the first miss is garbage (a caught Miss lets the program run on with wrong data): only the
	// effects before it may be applied, and the commit point is taken there.
	let cut = null;
	const miss = (op, p) => { if (!cut) cut = { n: effects.length, c: counts() }; const k = epoch + "\0" + op + "\0" + p; if (!misses.has(k)) misses.set(k, { op, path: p, e: op === "spawn" || op === "esm" ? 0 : epoch }); throw new Miss({ op, path: p }); };
	const look = (table, op, p) => { const T = epoch === 0 ? inp.fs : inp.layers?.[epoch - 1]; const v = T?.[table]?.[p]; if (v === undefined) miss(op, p); return v; };
	// Effects already applied by an earlier attempt (streamed, or before a sync spawn) are counted, not repeated.
	const C = inp.committed ?? { o1: 0, o2: 0, ops: 0 };
	let seen1 = 0, seen2 = 0, seenOps = 0;
	const counts = () => ({ o1: seen1, o2: seen2, ops: seenOps });
	const pushOp = (e) => { seenOps++; if (seenOps > C.ops) effects.push(e); };
	const out = (fd, s) => { let d = typeof s === "string" ? s : Buffer.from(s).toString("utf8");
		if (fd === 1 || fd === 2) { const was = fd === 1 ? seen1 : seen2, lim = fd === 1 ? C.o1 : C.o2; if (fd === 1) seen1 += d.length; else seen2 += d.length; if (was + d.length <= lim) return; if (was < lim) d = d.slice(lim - was); } if (inp.env.KNODE_DEBUG) console.log(`[guest ${fd} +${(performance.now() - T0r).toFixed(0)}ms] ${d.slice(0, 160)}`); const last = effects[effects.length - 1]; if (last && last.k === "out" && last.fd === fd && !(cut && effects.length <= cut.n)) last.data += d; else effects.push({ k: "out", fd, data: d }); };

	// ---- fs (synchronous over the fetched view, plus this run's own writes) ----
	function statOf(p, link) {
		if (newDirs.has(p)) return new Stats([S_IFDIR | 0o755, 4096, Date.now() / 1000, 0, 2, 0, 0, Date.now() / 1000, Date.now() / 1000, 8, 0]);
		if (overlay.has(p)) { const b = overlay.get(p); return new Stats([S_IFREG | 0o644, b.length, Date.now() / 1000, 0, 1, 0, 0, Date.now() / 1000, Date.now() / 1000, 0, 0]); }
		if (removed.has(p)) return "ENOENT";
		const v = look(link ? "lstat" : "stat", link ? "lstat" : "stat", p);
		return typeof v === "string" ? v : new Stats(v);
	}
	const enc = (o) => (typeof o === "string" ? o : o?.encoding);
	const fs = {
		readFileSync(p, o) {
			if (typeof p === "number") throw fsErr("EINVAL", "read", String(p));
			const a = abs(p);
			let b = overlay.get(a);
			if (!b) { if (removed.has(a)) throw fsErr("ENOENT", "open", a); const v = look("read", "read", a); if (typeof v === "string") throw fsErr(v, "open", a); b = v; }
			const e = enc(o);
			return e ? Buffer.from(b).toString(e) : Buffer.from(b);
		},
		existsSync(p) { try { return typeof statOf(abs(p), false) !== "string"; } catch (e) { if (e.knodeMiss) throw e; return false; } },
		statSync(p, o) { const s = statOf(abs(p), false); if (typeof s === "string") { if (o?.throwIfNoEntry === false && s === "ENOENT") return undefined; throw fsErr(s, "stat", abs(p)); } return s; },
		lstatSync(p, o) { const s = statOf(abs(p), true); if (typeof s === "string") { if (o?.throwIfNoEntry === false && s === "ENOENT") return undefined; throw fsErr(s, "lstat", abs(p)); } return s; },
		readdirSync(p, o) {
			const a = abs(p), v = newDirs.has(a) ? [] : look("readdir", "readdir", a);
			if (typeof v === "string") throw fsErr(v, "scandir", a);
			const names = new Map(v.map(([t, n]) => [n, t]));
			for (const k of overlay.keys()) if (path.dirname(k) === a) names.set(path.basename(k), "f");
			for (const k of newDirs) if (path.dirname(k) === a) names.set(path.basename(k), "d");
			for (const k of removed) if (path.dirname(k) === a) names.delete(path.basename(k));
			const list = [...names].sort((x, y) => (x[0] < y[0] ? -1 : 1));
			return o?.withFileTypes ? list.map(([n, t]) => new Dirent(n, t, a)) : list.map(([n]) => n);
		},
		realpathSync(p) { const a = abs(p); const v = look("realpath", "realpath", a); if (Array.isArray(v)) throw fsErr(v[0], "realpath", a); if (v.startsWith("E")) throw fsErr(v, "realpath", a); return v; },
		accessSync(p) { const s = statOf(abs(p), false); if (typeof s === "string") throw fsErr(s, "access", abs(p)); },
		writeFileSync(p, d, o) { const a = abs(p); const b = typeof d === "string" ? Buffer.from(d, enc(o) ?? "utf8") : Buffer.from(d.buffer ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : d); overlay.set(a, new Uint8Array(b)); removed.delete(a); pushOp({ k: "write", path: a, flags: 0, data: new Uint8Array(b) }); },
		appendFileSync(p, d) { const a = abs(p); const add = Buffer.from(typeof d === "string" ? d : d); let prev; try { prev = fs.readFileSync(a); } catch (e) { if (e.knodeMiss) throw e; prev = Buffer.alloc(0); } overlay.set(a, new Uint8Array(Buffer.concat([prev, add]))); pushOp({ k: "write", path: a, flags: 1, data: new Uint8Array(add) }); },
		mkdirSync(p, o) {
			const a = abs(p);
			const mk = (d) => { const s = statOf(d, false); if (typeof s !== "string") { if (s.isDirectory()) return false; throw fsErr("EEXIST", "mkdir", d); } if (s !== "ENOENT") throw fsErr(s, "mkdir", d); newDirs.add(d); removed.delete(d); pushOp({ k: "mkdir", path: d, mode: 0o777 }); return true; };
			if (!o?.recursive) { const s = statOf(a, false); if (typeof s !== "string") throw fsErr("EEXIST", "mkdir", a); const ps = statOf(path.dirname(a), false); if (typeof ps === "string") throw fsErr("ENOENT", "mkdir", a); mk(a); return undefined; }
			let first; let cur = ""; for (const x of a.split("/").filter(Boolean)) { cur += "/" + x; if (mk(cur)) first ??= cur; } return first;
		},
		unlinkSync(p) { const a = abs(p); overlay.delete(a); removed.add(a); pushOp({ k: "unlink", path: a }); },
		rmSync(p) { fs.unlinkSync(p); },
		// File descriptors: a write fd collects its bytes and becomes one write effect at close.
		openSync(p, flags = "r") {
			const a = abs(p), f = typeof flags === "number" ? (flags & 3 ? ((flags & 0o2000) ? "a" : "w") : "r") : String(flags);
			const fd = nextFd++;
			if (f.startsWith("r") && !f.includes("+")) { const b = fs.readFileSync(a); fds.set(fd, { path: a, mode: "r", buf: b, pos: 0 }); }
			else { const ps = statOf(path.dirname(a), false); if (typeof ps === "string") throw fsErr("ENOENT", "open", a); fds.set(fd, { path: a, mode: f.startsWith("a") ? "a" : "w", chunks: [], pos: 0 }); if (!f.startsWith("a")) { overlay.set(a, new Uint8Array(0)); removed.delete(a); } }
			return fd;
		},
		writeSync(fd, d, o, l, _pos) {
			if (fd === 1 || fd === 2) { out(fd, typeof d === "string" ? d : Buffer.from(d.buffer ?? d, d.byteOffset ?? 0, d.byteLength)); return typeof d === "string" ? Buffer.byteLength(d) : d.byteLength; }
			const h = fds.get(fd); if (!h || h.mode === "r") throw fsErr("EBADF", "write", String(fd));
			let b = typeof d === "string" ? Buffer.from(d, typeof l === "string" ? l : "utf8") : Buffer.from(d.buffer ?? d, (d.byteOffset ?? 0) + (typeof o === "number" ? o : 0), typeof l === "number" ? l : d.byteLength - (typeof o === "number" ? o : 0));
			h.chunks.push(new Uint8Array(b)); return b.length;
		},
		readSync(fd, buf, off = 0, len, pos) {
			if (typeof off === "object" && off) ({ offset: off = 0, length: len, position: pos } = off);
			const h = fds.get(fd); if (!h || h.mode !== "r") throw fsErr("EBADF", "read", String(fd));
			len ??= buf.byteLength - off; const at = typeof pos === "number" && pos >= 0 ? pos : h.pos;
			const n = Math.max(0, Math.min(len, h.buf.length - at)); new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).set(h.buf.subarray(at, at + n), off);
			if (!(typeof pos === "number" && pos >= 0)) h.pos += n; return n;
		},
		fstatSync(fd) { const h = fds.get(fd); if (!h) throw fsErr("EBADF", "fstat", String(fd)); return h.mode === "r" ? fs.statSync(h.path) : statOf(h.path, false); },
		closeSync(fd) {
			const h = fds.get(fd); if (!h) throw fsErr("EBADF", "close", String(fd)); fds.delete(fd);
			if (h.mode === "r") return;
			const data = new Uint8Array(Buffer.concat(h.chunks));
			if (h.mode === "a") { let prev; try { prev = overlay.get(h.path) ?? fs.readFileSync(h.path); } catch (e) { if (e.knodeMiss) throw e; prev = Buffer.alloc(0); } overlay.set(h.path, new Uint8Array(Buffer.concat([prev, data]))); pushOp({ k: "write", path: h.path, flags: 1, data }); }
			else { overlay.set(h.path, data); pushOp({ k: "write", path: h.path, flags: 0, data }); }
		},
		fsyncSync() {}, fdatasyncSync() {}, ftruncateSync() {},
		utimesSync() {}, chmodSync() {}, renameSync(a0, b0) { const a = abs(a0), b = abs(b0); const d = fs.readFileSync(a); fs.writeFileSync(b, d); fs.unlinkSync(a); },
		copyFileSync(a0, b0) { fs.writeFileSync(b0, fs.readFileSync(a0)); },
		watch() { throw new Error("knode M1: fs.watch is not bridged"); }, watchFile() {}, unwatchFile() {},
		constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2 },
		Stats, Dirent,
	};
	fs.realpathSync.native = fs.realpathSync;
	// Callback and promise forms over the same view (a miss still restarts the run).
	const promises = {};
	for (const n of ["readFile", "stat", "lstat", "readdir", "realpath", "access", "writeFile", "appendFile", "mkdir", "unlink", "rm", "rename", "copyFile", "open", "close", "fstat", "utimes", "chmod"]) {
		const f = fs[n + "Sync"];
		promises[n] = async (...a) => f(...a);
		fs[n] = (...a) => { const cb = typeof a[a.length - 1] === "function" ? a.pop() : () => {}; let r, err = null; try { r = f(...a); } catch (e) { if (e.knodeMiss) throw e; err = e; } timers.setTimeout(() => cb(err, r), 0); };
	}
	fs.exists = (p, cb) => { const r = fs.existsSync(p); timers.setTimeout(() => cb(r), 0); };
	fs.promises = promises;

	// ---- timers: tracked, so the run ends when nothing is pending (node's event loop) ----
	let pending = 0, wake = null;
	const settle = () => { if (pending === 0 && wake) { const w = wake; wake = null; w(); } };
	let fatal = null;
	const guard = (fn, args) => { try { fn(...args); } catch (e) { fatal ??= e; } };
	const timers = {
		setTimeout(fn, ms = 0, ...args) { pending++; let done = false; const h = RT.setTimeout(() => { done = true; pending--; guard(fn, args); settle(); }, ms); return { h, ref() { return this; }, unref() { if (!done) { done = true; pending--; settle(); } return this; }, hasRef() { return !done; }, [Symbol.toPrimitive]() { return h; }, _clear() { if (!done) { done = true; pending--; RT.clearTimeout(h); settle(); } } }; },
		clearTimeout(t) { t?._clear?.(); },
		setInterval(fn, ms = 0, ...args) { pending++; let done = false; const h = RT.setInterval(() => guard(fn, args), ms); return { h, ref() { return this; }, unref() { if (!done) { done = true; pending--; settle(); } return this; }, _clear() { if (!done) { done = true; pending--; RT.clearInterval(h); settle(); } } }; },
		clearInterval(t) { t?._clear?.(); },
		setImmediate(fn, ...args) { return timers.setTimeout(fn, 0, ...args); },
		clearImmediate(t) { t?._clear?.(); },
	};

	// ---- process and console ----
	const proc = new EventEmitter();
	const stream = (fd) => Object.assign(new EventEmitter(), { fd, isTTY: false, writable: true, columns: 80, write(s, e, cb) { out(fd, typeof s === "string" ? s : Buffer.from(s)); if (typeof e === "function") e(); else if (cb) cb(); return true; }, end(s) { if (s) this.write(s); }, cork() {}, uncork() {}, hasColors() { return false; }, getColorDepth() { return 1; } });
	const t0 = performance.now();
	Object.assign(proc, {
		argv: inp.argv, argv0: "node", execArgv: inp.execArgv, env: { ...inp.env }, execPath: inp.execPath ?? "/usr/bin/node", pid: inp.pid ?? 1, ppid: 1, title: "node",
		platform: "linux", arch: "arm64", version: "v24.22.3", versions: { node: "24.22.3", v8: "host" }, release: { name: "node" }, config: { variables: {} }, features: {},
		cwd: () => cwd, chdir: (d) => { const a = abs(d); const s = statOf(a, false); if (typeof s === "string" || !s.isDirectory()) throw fsErr(typeof s === "string" ? s : "ENOTDIR", "chdir", a); cwd = a; },
		exit: (c) => { throw new Exit(c ?? proc.exitCode ?? 0); }, exitCode: undefined, abort: () => { throw new Exit(134); },
		nextTick: (fn, ...a) => queueMicrotask(() => guard(fn, a)),
		hrtime: Object.assign((p) => { const t = performance.now() - t0; const s = Math.floor(t / 1000), ns = Math.floor((t % 1000) * 1e6); if (!p) return [s, ns]; let ds = s - p[0], dn = ns - p[1]; if (dn < 0) { ds--; dn += 1e9; } return [ds, dn]; }, { bigint: () => BigInt(Math.floor((performance.now() - t0) * 1e6)) }),
		uptime: () => (performance.now() - t0) / 1000, memoryUsage: Object.assign(() => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), { rss: () => 0 }),
		cpuUsage: () => ({ user: 0, system: 0 }), umask: () => 0o022, getuid: () => inp.uid ?? 1000, getgid: () => inp.gid ?? 1000, geteuid: () => inp.uid ?? 1000, getegid: () => inp.gid ?? 1000,
		emitWarning: (w) => out(2, `(node) Warning: ${w?.message ?? w}\n`), binding: () => { throw new Error("process.binding is not supported"); },
		stdout: stream(1), stderr: stream(2), stdin: Object.assign(new EventEmitter(), { fd: 0, isTTY: false, setEncoding() {}, resume() {}, pause() {} }),
	});
	const fmt = (...a) => util.format(...a) + "\n";
	const cnts = {}, tm = {};
	const con = {
		log: (...a) => out(1, fmt(...a)), info: (...a) => out(1, fmt(...a)), debug: (...a) => out(1, fmt(...a)),
		warn: (...a) => out(2, fmt(...a)), error: (...a) => out(2, fmt(...a)), trace: (...a) => out(2, fmt("Trace:", ...a)),
		dir: (o, opt) => out(1, util.inspect(o, opt) + "\n"), table: (o) => out(1, util.inspect(o) + "\n"), assert: (c, ...a) => { if (!c) out(2, fmt("Assertion failed:", ...a)); },
		count: (l = "default") => out(1, `${l}: ${(cnts[l] = (cnts[l] ?? 0) + 1)}\n`), time: (l = "default") => { tm[l] = performance.now(); }, timeEnd: (l = "default") => out(1, `${l}: ${(performance.now() - tm[l]).toFixed(3)}ms\n`), timeLog: (l = "default") => out(1, `${l}: ${(performance.now() - tm[l]).toFixed(3)}ms\n`), group() {}, groupEnd() {},
	};
	// ---- child_process: async through the Bridge (events into a Sink), sync by restart (host runs it between attempts) ----
	let syncIdx = 0, asyncIdx = 0, flushing = null;
	const flush = async () => { if (!inp.bridge || !effects.length || misses.size) return; const b = effects.splice(0); await inp.bridge.emit(b, counts()); };
	const scheduleFlush = () => { if (!flushing) flushing = Promise.resolve().then(async () => { try { await flush(); } finally { flushing = null; } }); };
	const toNode = (f) => (!proc.env.KNODE_REAL_NODE && (f === "node" || f === "/usr/bin/node" || f === "/usr/local/bin/node" || f === proc.execPath) ? inp.execPath ?? f : f);
	const specOf = (file, args, o = {}) => {
		let f = String(file), a = (args ?? []).map(String);
		if (o.shell) { a = ["-c", [f, ...a].join(" ")]; f = typeof o.shell === "string" ? o.shell : "/bin/sh"; }
		const io = (k) => (typeof o.stdio === "string" ? o.stdio : Array.isArray(o.stdio) ? (o.stdio[k] ?? "pipe") : "pipe");
		return { file: toNode(f), args: a, cwd: o.cwd ? abs(o.cwd) : cwd, env: Object.fromEntries(Object.entries(o.env ?? proc.env).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])), stdin: io(0), stdout: io(1), stderr: io(2) };
	};
	function childProcess() {
		function spawnSync(file, args, o) {
			if (!Array.isArray(args)) { o = args; args = []; }
			o = o ?? {};
			const i = syncIdx++;
			const r = inp.spawned?.[i];
			if (!r) { const sp = specOf(file, args, o); if (o.input !== undefined) sp.input = [...Buffer.from(o.input)]; miss("spawn", JSON.stringify({ i, spec: sp })); }
			epoch = i + 1;
			const e = o.encoding && o.encoding !== "buffer" ? o.encoding : null;
			const so = Buffer.from(r.stdout), se = Buffer.from(r.stderr);
			const res = { pid: 0, status: r.status, signal: null, stdout: e ? so.toString(e) : so, stderr: e ? se.toString(e) : se };
			res.output = [null, res.stdout, res.stderr];
			if (r.error) res.error = Object.assign(new Error(`spawnSync ${file} ${r.error}`), { code: r.error, errno: -2, syscall: "spawnSync " + file, path: file });
			return res;
		}
		const syncThrow = (r, what, o) => {
			if (r.error) throw r.error;
			if (o?.stdio === undefined && r.stderr?.length) out(2, r.stderr);
			if (r.status !== 0) { const err = new Error(`Command failed: ${what}\n${String(r.stderr ?? "")}`); Object.assign(err, { status: r.status, signal: null, output: r.output, pid: 0, stdout: r.stdout, stderr: r.stderr }); throw err; }
			return r.stdout;
		};
		const execSync = (cmd, o = {}) => syncThrow(spawnSync("/bin/sh", ["-c", String(cmd)], { ...o, shell: false }), cmd, o);
		const execFileSync = (f, a, o) => { if (!Array.isArray(a)) { o = a; a = []; } return syncThrow(spawnSync(f, a, o ?? {}), [f, ...a].join(" "), o); };
		class Sink extends RpcTarget { constructor(cp) { super(); this.cp = cp; } event(t, a) { this.cp._event(t, a); scheduleFlush(); } }
		const readable = () => { const r = new EventEmitter(); r.enc = null; r.setEncoding = (e) => { r.enc = e; return r; }; r.pipe = (d) => { r.on("data", (c) => d.write(c)); return d; }; r.resume = () => r; r.pause = () => r; r.unref = () => r; r.destroy = () => r; r[Symbol.asyncIterator] = async function* () { const q = []; let done = false, w = null; r.on("data", (c) => { q.push(c); w?.(); }); r.on("end", () => { done = true; w?.(); }); for (;;) { if (q.length) { yield q.shift(); continue; } if (done) return; await new Promise((x) => (w = x)); w = null; } }; return r; };
		function spawn(file, args, o) {
			if (!Array.isArray(args)) { o = args; args = []; }
			o = o ?? {};
			const sp = specOf(file, args, o), i = asyncIdx++;
			const cp = new EventEmitter();
			cp.stdout = sp.stdout === "pipe" ? readable() : null; cp.stderr = sp.stderr === "pipe" ? readable() : null;
			cp.exitCode = null; cp.signalCode = null; cp.killed = false; cp.spawnfile = sp.file; cp.spawnargs = [sp.file, ...sp.args];
			let h = null; const early = []; let ended = false;
			cp.stdin = sp.stdin === "pipe" ? { write: (d, e, cb) => { const b = new Uint8Array(Buffer.from(d, typeof e === "string" ? e : undefined)); if (h === null) early.push(b); else inp.bridge.stdin(h, b); (typeof e === "function" ? e : cb)?.(); return true; }, end: (d) => { if (d) cp.stdin.write(d); ended = true; if (h !== null) inp.bridge.stdinEnd(h); }, on() { return cp.stdin; }, once() { return cp.stdin; }, destroy() {} } : null;
			let open = true; pending++;
			const fin = () => { if (open) { open = false; pending--; settle(); } };
			cp._event = (t, a) => {
				if (t === "stdout" || t === "stderr") { const s = cp[t]; const b = Buffer.from(a); if (s) s.emit("data", s.enc ? b.toString(s.enc) : b); return; }
				if (t === "exit") { cp.exitCode = a; cp.stdout?.emit("end"); cp.stderr?.emit("end"); cp.stdout?.emit("close"); cp.stderr?.emit("close"); cp.emit("exit", a, null); cp.emit("close", a, null); fin(); }
			};
			cp.kill = (sig = "SIGTERM") => { cp.killed = true; const n = typeof sig === "number" ? sig : ({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2, SIGHUP: 1 })[sig] ?? 15; if (h !== null) inp.bridge.kill(h, n); return true; };
			cp.ref = () => cp; cp.unref = () => { fin(); return cp; };
			(async () => { await flush(); const r = await inp.bridge.spawn(i, sp, new Sink(cp)); if (r.error) { const err = Object.assign(new Error(`spawn ${sp.file} ${r.error}`), { code: r.error, errno: -2, syscall: "spawn " + sp.file, path: sp.file }); cp.emit("error", err); cp.emit("close", -2, null); fin(); return; } h = r.h; cp.pid = r.pid; cp.emit("spawn"); for (const b of early) inp.bridge.stdin(h, b); if (ended) inp.bridge.stdinEnd(h); })().catch((e) => { fatal ??= e; fin(); });
			return cp;
		}
		const collect = (cp, o, cb, what) => {
			const so = [], se = [];
			cp.stdout?.on("data", (c) => so.push(Buffer.from(c))); cp.stderr?.on("data", (c) => se.push(Buffer.from(c)));
			cp.on("error", (e) => cb?.(e, "", ""));
			cp.on("close", (code) => { if (code === -2) return; const enc = o?.encoding === "buffer" ? null : o?.encoding ?? "utf8"; const a = Buffer.concat(so), b = Buffer.concat(se); const sa = enc ? a.toString(enc) : a, sb = enc ? b.toString(enc) : b; const err = code === 0 ? null : Object.assign(new Error(`Command failed: ${what}\n${String(sb)}`), { code, killed: false, signal: null, cmd: what }); cb?.(err, sa, sb); });
			return cp;
		};
		const exec = (cmd, o, cb) => { if (typeof o === "function") { cb = o; o = {}; } return collect(spawn("/bin/sh", ["-c", String(cmd)], o ?? {}), o, cb, cmd); };
		const execFile = (f, a, o, cb) => { if (typeof a === "function") { cb = a; a = []; o = {}; } else if (typeof o === "function") { cb = o; o = Array.isArray(a) ? {} : a; if (!Array.isArray(a)) a = []; } return collect(spawn(f, a ?? [], o ?? {}), o, cb, [f, ...(a ?? [])].join(" ")); };
		const fork = (m, a, o) => spawn(inp.execPath ?? "/usr/bin/node", [m, ...(a ?? [])], { stdio: "inherit", ...o });
		return { spawn, spawnSync, exec, execSync, execFile, execFileSync, fork, ChildProcess: EventEmitter };
	}
	// ---- net and http over the guest's sockets: the agent owns them; bytes come into a Sink, go out through the Bridge ----
	let netUsed = false;
	function netHttp() {
		class NetSink extends RpcTarget { constructor(f) { super(); this.f = f; } event(t, a) { try { this.f(t, a); } catch (e) { fatal ??= e; } scheduleFlush(); } }
		const keep = (on) => { if (on) pending++; else { pending--; settle(); } };
		class Socket extends EventEmitter {
			constructor() { super(); this.h = null; this.open = false; this.ended = false; this.destroyed = false; this.enc = null; this.remoteAddress = "127.0.0.1"; this.remotePort = 0; this.localAddress = "127.0.0.1"; this.bytesWritten = 0; this.q = []; this.writable = true; this.readable = true; this.encrypted = false; }
			_attach(h) { this.h = h; this.open = true; keep(true); for (const [d, end] of this.q) { if (d) inp.bridge.send(h, d); if (end) inp.bridge.shut(h); } this.q = []; }
			_data(d) { const b = Buffer.from(d); this.emit("data", this.enc ? b.toString(this.enc) : b); }
			_end() { if (this.ended) return; this.ended = true; this.readable = false; this.emit("end"); this._close(); }
			_close() { if (!this.open) return; this._wflush(); this.open = false; this.destroyed = true; keep(false); if (this.h !== null) inp.bridge.close(this.h); this.emit("close", false); }
			// Writes in one microtask go out as one send (one segment, one RPC).
			write(d, e, cb) { if (typeof e === "function") { cb = e; e = undefined; } const b = new Uint8Array(typeof d === "string" ? Buffer.from(d, e ?? "utf8") : Buffer.from(d)); this.bytesWritten += b.length; if (this.h === null) { this.q.push([b, false]); cb?.(); return true; } (this.wq ??= []).push(b); if (this.wq.length === 1) queueMicrotask(() => this._wflush()); cb?.(); return true; }
			_wflush() { const l = this.wq; this.wq = []; if (!l?.length || this.h === null) return; inp.bridge.send(this.h, l.length === 1 ? l[0] : new Uint8Array(Buffer.concat(l))); }
			end(d, e, cb) { if (typeof d === "function") { cb = d; d = undefined; } if (d) this.write(d, e); this.writable = false; if (this.h === null) this.q.push([null, true]); else { this._wflush(); inp.bridge.shut(this.h); } cb?.(); this.emit("finish"); return this; }
			destroy(err) { if (err) this.emit("error", err); this._close(); return this; }
			destroySoon() { this.end(); }
			setEncoding(e) { this.enc = e; return this; } setNoDelay() { return this; } setKeepAlive() { return this; } setTimeout(ms, cb) { if (cb) this.once("timeout", cb); return this; }
			pause() { return this; } resume() { return this; } ref() { return this; } unref() { return this; } address() { return { address: this.localAddress, family: "IPv4", port: this.localPort ?? 0 }; }
			pipe(dst) { this.on("data", (c) => dst.write(c)); this.on("end", () => dst.end?.()); return dst; }
			cork() {} uncork() {}
		}
		class Server extends EventEmitter {
			constructor(o, onConn) { super(); if (typeof o === "function") onConn = o; if (onConn) this.on("connection", onConn); this.h = null; this.listening = false; this.socks = new Map(); }
			listen(...a) {
				const cb = typeof a[a.length - 1] === "function" ? a.pop() : null;
				let port = 0, host = "0.0.0.0";
				if (typeof a[0] === "object" && a[0]) { port = a[0].port ?? 0; host = a[0].host ?? host; } else { port = Number(a[0] ?? 0); if (typeof a[1] === "string") host = a[1]; }
				if (cb) this.once("listening", cb);
				netUsed = true; keep(true);
				const sink = new NetSink((t, x) => {
					if (t === "accept") { const s = new Socket(); s.remoteAddress = x.ip; s.remotePort = x.port; s.localPort = this.port; this.socks.set(x.h, s); s._attach(x.h); this.emit("connection", s); }
					else if (t === "data") this.socks.get(x.h)?._data(x.d);
					else if (t === "end") { const s = this.socks.get(x.h); this.socks.delete(x.h); s?._end(); }
				});
				(async () => { await flush(); const r = await inp.bridge.listen(port, host, sink); if (r.error) { keep(false); const e = Object.assign(new Error(`listen ${r.error}: address already in use ${host}:${port}`), { code: r.error, syscall: "listen", port }); this.emit("error", e); if (!this.listenerCount("error")) fatal ??= e; return; } this.h = r.h; this.port = r.port; this.listening = true; this.emit("listening"); })().catch((e) => { fatal ??= e; });
				return this;
			}
			address() { return { address: "0.0.0.0", family: "IPv4", port: this.port ?? 0 }; }
			close(cb) { if (this.h !== null) inp.bridge.close(this.h); if (this.listening) { this.listening = false; keep(false); } for (const s of this.socks.values()) s._close(); this.socks.clear(); if (cb) timers.setTimeout(cb, 0); this.emit("close"); return this; }
			ref() { return this; } unref() { return this; } getConnections(cb) { cb(null, this.socks.size); }
		}
		function connect(...a) {
			const cb = typeof a[a.length - 1] === "function" ? a.pop() : null;
			const o = typeof a[0] === "object" ? a[0] : { port: a[0], host: a[1] };
			const s = new Socket(); s.remotePort = Number(o.port); s.remoteAddress = o.host ?? "127.0.0.1";
			if (cb) s.once("connect", cb);
			netUsed = true;
			const sink = new NetSink((t, x) => { if (t === "data") s._data(x.d); else if (t === "end") s._end(); });
			(async () => { await flush(); const r = await inp.bridge.connect(Number(o.port), o.host ?? "127.0.0.1", sink); if (r.error) { s.emit("error", Object.assign(new Error(`connect ${r.error} ${o.host ?? "127.0.0.1"}:${o.port}`), { code: r.error, syscall: "connect" })); s.emit("close", true); return; } s._attach(r.h); s.emit("connect"); s.emit("ready"); })().catch((e) => { fatal ??= e; });
			return s;
		}
		const net = { Server, Socket, createServer: (o, f) => new Server(o, f), connect, createConnection: connect, isIP: (x) => (/^\d+\.\d+\.\d+\.\d+$/.test(x) ? 4 : x.includes(":") ? 6 : 0), isIPv4: (x) => /^\d+\.\d+\.\d+\.\d+$/.test(x), isIPv6: (x) => x.includes(":") };

		// ---- HTTP/1.1 ----
		const STATUS_CODES = { 100: "Continue", 101: "Switching Protocols", 200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 206: "Partial Content", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable", 408: "Request Timeout", 409: "Conflict", 410: "Gone", 411: "Length Required", 412: "Precondition Failed", 413: "Payload Too Large", 415: "Unsupported Media Type", 416: "Range Not Satisfiable", 422: "Unprocessable Entity", 429: "Too Many Requests", 500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
		const METHODS = ["ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LINK", "LOCK", "M-SEARCH", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS", "PATCH", "POST", "PROPFIND", "PROPPATCH", "PURGE", "PUT", "QUERY", "REBIND", "REPORT", "SEARCH", "SOURCE", "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE"];
		const Readable = streamMod.Readable ?? streamMod.default?.Readable;
		class IncomingMessage extends Readable {
			constructor(socket) { super(); this.socket = socket; this.connection = socket; this.headers = {}; this.rawHeaders = []; this.trailers = {}; this.rawTrailers = []; this.httpVersion = "1.1"; this.httpVersionMajor = 1; this.httpVersionMinor = 1; this.method = null; this.url = ""; this.statusCode = null; this.statusMessage = null; this.complete = false; this.aborted = false; }
			_read() {}
			setTimeout(ms, cb) { if (cb) this.once("timeout", cb); return this; }
		}
		const parseHead = (head) => {
			const lines = head.split("\r\n"), first = lines.shift(), headers = {}, raw = [];
			for (const l of lines) { const i = l.indexOf(":"); if (i < 1) continue; const k = l.slice(0, i).trim(), v = l.slice(i + 1).trim(); raw.push(k, v); const lk = k.toLowerCase(); if (lk === "set-cookie") (headers[lk] ??= []).push(v); else headers[lk] = headers[lk] === undefined ? v : `${headers[lk]}, ${v}`; }
			return { first, headers, raw };
		};
		/** Feeds bytes to a message parser: head, then a body by content-length, chunked, or until close. */
		function parser(onHead, onBody, onDone, opts = {}) {
			let buf = Buffer.alloc(0), state = "head", left = 0, msg = null;
			const feed = (d) => {
				buf = buf.length ? Buffer.concat([buf, Buffer.from(d)]) : Buffer.from(d);
				for (;;) {
					if (state === "head") {
						const i = buf.indexOf("\r\n\r\n"); if (i < 0) return;
						const h = parseHead(buf.subarray(0, i).toString("latin1")); buf = buf.subarray(i + 4);
						msg = onHead(h);
						const te = (h.headers["transfer-encoding"] ?? "").toLowerCase(), cl = h.headers["content-length"];
						if (msg.noBody) state = "done";
						else if (te.includes("chunked")) state = "chunk";
						else if (cl !== undefined) { left = Number(cl); state = left > 0 ? "len" : "done"; }
						else state = opts.closeDelimited?.(h) ? "close" : "done";
					}
					if (state === "len") { if (!buf.length) return; const n = Math.min(left, buf.length); onBody(msg, buf.subarray(0, n)); buf = buf.subarray(n); left -= n; if (left > 0) return; state = "done"; }
					if (state === "chunk") { const i = buf.indexOf("\r\n"); if (i < 0) return; const n = parseInt(buf.subarray(0, i).toString("latin1"), 16); if (buf.length < i + 2 + n + 2) return; if (n === 0) { const j = buf.indexOf("\r\n\r\n", i); if (j < 0 && buf.length < i + 4) return; buf = buf.subarray(j >= 0 ? j + 4 : i + 4); state = "done"; } else { onBody(msg, buf.subarray(i + 2, i + 2 + n)); buf = buf.subarray(i + 2 + n + 2); continue; } }
					if (state === "close") { if (buf.length) { onBody(msg, buf); buf = Buffer.alloc(0); } return; }
					if (state === "done") { const m = msg; msg = null; state = "head"; onDone(m); if (!buf.length) return; }
				}
			};
			return { feed, end: () => { if (state === "close" && msg) { const m = msg; msg = null; state = "head"; onDone(m); } } };
		}
		class OutgoingMessage extends EventEmitter {
			constructor() { super(); this._h = new Map(); this.headersSent = false; this.finished = false; this.writableEnded = false; this.writableFinished = false; this.chunked = false; this.sendDate = true; }
			setHeader(k, v) { this._h.set(String(k).toLowerCase(), [k, v]); return this; }
			appendHeader(k, v) { const o = this.getHeader(k); this.setHeader(k, o === undefined ? v : [].concat(o, v)); return this; }
			getHeader(k) { return this._h.get(String(k).toLowerCase())?.[1]; }
			getHeaders() { return Object.fromEntries([...this._h].map(([k, [, v]]) => [k, v])); }
			getHeaderNames() { return [...this._h.keys()]; }
			hasHeader(k) { return this._h.has(String(k).toLowerCase()); }
			removeHeader(k) { this._h.delete(String(k).toLowerCase()); }
			get _header() { return this.headersSent ? "sent" : null; }
			_headLines() { let s = ""; for (const [, [k, v]] of this._h) for (const x of [].concat(v)) s += `${k}: ${x}\r\n`; return s; }
			setTimeout(ms, cb) { if (cb) this.once("timeout", cb); return this; }
			flushHeaders() { if (!this.headersSent) this._sendHead(); }
			cork() {} uncork() {}
		}
		class ServerResponse extends OutgoingMessage {
			constructor(req) { super(); this.req = req; this.socket = req.socket; this.connection = req.socket; this.statusCode = 200; this.statusMessage = undefined; this._keep = true; }
			writeHead(code, msg, hdrs) { if (typeof msg === "object" && msg) { hdrs = msg; msg = undefined; } this.statusCode = code; if (msg) this.statusMessage = msg; if (hdrs) { if (Array.isArray(hdrs)) for (let i = 0; i < hdrs.length; i += 2) this.setHeader(hdrs[i], hdrs[i + 1]); else for (const [k, v] of Object.entries(hdrs)) this.setHeader(k, v); } this._sendHead(); return this; }
			_sendHead(bodyLen) {
				if (this.headersSent) return;
				const noBody = this.req.method === "HEAD" || this.statusCode === 204 || this.statusCode === 304;
				if (!this.hasHeader("content-length") && !this.hasHeader("transfer-encoding") && !noBody) { if (bodyLen !== undefined) this.setHeader("Content-Length", bodyLen); else { this.setHeader("Transfer-Encoding", "chunked"); this.chunked = true; } }
				if (this.sendDate && !this.hasHeader("date")) this.setHeader("Date", new Date().toUTCString());
				const conn = String(this.getHeader("connection") ?? "").toLowerCase();
				if (conn === "close") this._keep = false;
				if (!this.hasHeader("connection")) this.setHeader("Connection", this._keep ? "keep-alive" : "close");
				if (this._keep && !this.hasHeader("keep-alive")) this.setHeader("Keep-Alive", "timeout=5");
				this.headersSent = true;
				this.socket.write(`HTTP/1.1 ${this.statusCode} ${this.statusMessage ?? STATUS_CODES[this.statusCode] ?? "unknown"}\r\n${this._headLines()}\r\n`, "latin1");
			}
			write(c, e, cb) { if (typeof e === "function") { cb = e; e = undefined; } if (!this.headersSent) this._sendHead(); if (c === undefined || c === null || this.req.method === "HEAD") { cb?.(); return true; } const b = typeof c === "string" ? Buffer.from(c, e ?? "utf8") : Buffer.from(c); if (!b.length) { cb?.(); return true; } if (this.chunked) this.socket.write(Buffer.concat([Buffer.from(b.length.toString(16) + "\r\n"), b, Buffer.from("\r\n")])); else this.socket.write(b); cb?.(); return true; }
			end(c, e, cb) {
				if (typeof c === "function") { cb = c; c = undefined; } else if (typeof e === "function") { cb = e; e = undefined; }
				if (this.finished) { cb?.(); return this; }
				if (!this.headersSent) { const b = c === undefined || c === null ? Buffer.alloc(0) : typeof c === "string" ? Buffer.from(c, e ?? "utf8") : Buffer.from(c); this._sendHead(b.length); if (b.length && this.req.method !== "HEAD") this.socket.write(b); }
				else { if (c !== undefined && c !== null) this.write(c, e); if (this.chunked) this.socket.write("0\r\n\r\n"); }
				this.finished = this.writableEnded = this.writableFinished = true;
				this.emit("prefinish"); this.emit("finish"); cb?.();
				if (!this._keep) this.socket.end();
				this._done?.();
				this.emit("close");
				return this;
			}
			assignSocket() {} detachSocket() {} writeContinue() { this.socket.write("HTTP/1.1 100 Continue\r\n\r\n"); }
		}
		class HttpServer extends Server {
			constructor(o, h) {
				if (typeof o === "function") { h = o; o = {}; }
				super();
				if (h) this.on("request", h);
				this.on("connection", (sock) => {
					const queue = []; let busy = false;
					const next = () => { if (busy || !queue.length) return; busy = true; const [req, res] = queue.shift(); res._done = () => { busy = false; next(); }; this.emit("request", req, res); };
					const p = parser((h2) => {
						const [method, url, ver] = h2.first.split(" ");
						const req = new IncomingMessage(sock);
						req.method = method; req.url = url; req.httpVersion = (ver ?? "HTTP/1.1").slice(5); [req.httpVersionMajor, req.httpVersionMinor] = req.httpVersion.split(".").map(Number);
						req.headers = h2.headers; req.rawHeaders = h2.raw;
						const res = new ServerResponse(req);
						res._keep = req.httpVersion === "1.1" ? String(req.headers.connection ?? "").toLowerCase() !== "close" : String(req.headers.connection ?? "").toLowerCase() === "keep-alive";
						queue.push([req, res]); next();
						return req;
					}, (req, b) => req.push(Buffer.from(b)), (req) => { req.complete = true; req.push(null); });
					sock.on("data", (d) => p.feed(d));
					sock.on("end", () => p.end());
				});
			}
		}
		// ---- client: http.request / get, a keep-alive Agent ----
		class Agent extends EventEmitter {
			constructor(o = {}) { super(); this.keepAlive = !!o.keepAlive; this.maxSockets = o.maxSockets ?? Infinity; this.free = new Map(); this.options = o; }
			_get(key, port, host) { const l = this.free.get(key); if (l?.length) { const s = l.pop(); s.removeAllListeners("data"); s.removeAllListeners("end"); return s; } return connect({ port, host }); }
			_put(key, s) { if (!this.keepAlive || s.ended) { s.end(); return; } (this.free.get(key) ?? this.free.set(key, []).get(key)).push(s); }
			destroy() { for (const l of this.free.values()) for (const s of l) s._close(); this.free.clear(); }
		}
		const globalAgent = new Agent({ keepAlive: true });
		class ClientRequest extends OutgoingMessage {
			constructor(o, cb) {
				super();
				if (typeof o === "string" || o instanceof URL) { const u = new URL(String(o)); o = { protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search }; }
				this.method = (o.method ?? "GET").toUpperCase(); this.path = o.path ?? "/"; this.host = o.hostname ?? o.host ?? "127.0.0.1"; this.port = Number(o.port ?? 80);
				this.agent = o.agent === false ? new Agent() : o.agent ?? globalAgent; this.sendDate = false;
				if (cb) this.once("response", cb);
				for (const [k, v] of Object.entries(o.headers ?? {})) this.setHeader(k, v);
				if (!this.hasHeader("host")) this.setHeader("Host", `${this.host}${this.port === 80 ? "" : ":" + this.port}`);
				if (!this.hasHeader("connection")) this.setHeader("Connection", this.agent.keepAlive ? "keep-alive" : "close");
				this._body = []; this.key = `${this.host}:${this.port}`;
				this.socket = this.agent._get(this.key, this.port, this.host);
				this.socket.on("error", (e) => this.emit("error", e));
				const done = (res) => { res.complete = true; res.push(null); const k = String(res.headers.connection ?? "").toLowerCase() !== "close"; this.socket.removeAllListeners("data"); this.socket.removeAllListeners("end"); if (k) this.agent._put(this.key, this.socket); else this.socket.end(); };
				const p = parser((h2) => { const [, code, ...msg] = h2.first.split(" "); const res = new IncomingMessage(this.socket); res.statusCode = Number(code); res.statusMessage = msg.join(" "); res.headers = h2.headers; res.rawHeaders = h2.raw; res.noBody = this.method === "HEAD" || res.statusCode === 204 || res.statusCode === 304; this.res = res; this.emit("response", res); return res; }, (res, b) => res.push(Buffer.from(b)), done, { closeDelimited: () => true });
				this.socket.on("data", (d) => p.feed(d));
				this.socket.on("end", () => p.end());
			}
			write(c, e) { this._body.push(typeof c === "string" ? Buffer.from(c, e ?? "utf8") : Buffer.from(c)); return true; }
			end(c, e, cb) { if (typeof c === "function") { cb = c; c = undefined; } if (c !== undefined) this.write(c, e); const b = Buffer.concat(this._body); if (b.length || ["POST", "PUT", "PATCH"].includes(this.method)) this.setHeader("Content-Length", b.length); this.socket.write(Buffer.concat([Buffer.from(`${this.method} ${this.path} HTTP/1.1\r\n${this._headLines()}\r\n`, "latin1"), b])); this.headersSent = true; this.finished = true; cb?.(); return this; }
			abort() { this.socket._close(); } destroy() { this.socket._close(); return this; } setNoDelay() {} setSocketKeepAlive() {}
		}
		const request = (o, cb, c2) => { if ((typeof o === "string" || o instanceof URL) && cb && typeof cb === "object") { const u = new URL(String(o)); o = { ...cb, hostname: u.hostname, port: u.port, path: u.pathname + u.search }; cb = c2; } return new ClientRequest(o, cb); };
		const get = (o, cb, c2) => { const r = request(o, cb, c2); r.end(); return r; };
		const http = { createServer: (o, h) => new HttpServer(o, h), Server: HttpServer, IncomingMessage, ServerResponse, OutgoingMessage, ClientRequest, Agent, globalAgent, request, get, STATUS_CODES, METHODS, maxHeaderSize: 16384, validateHeaderName() {}, validateHeaderValue() {} };
		return { net, http };
	}
	const os = { EOL: "\n", platform: () => "linux", arch: () => "arm64", type: () => "Linux", release: () => "7.3.0", hostname: () => "unkernel", homedir: () => proc.env.HOME ?? "/", tmpdir: () => proc.env.TMPDIR ?? "/tmp", cpus: () => [{ model: "kwemu", speed: 0, times: {} }], availableParallelism: () => 1, totalmem: () => 96 << 20, freemem: () => 64 << 20, endianness: () => "LE", userInfo: () => ({ uid: proc.getuid(), gid: proc.getgid(), username: proc.env.USER ?? "user", homedir: proc.env.HOME ?? "/", shell: proc.env.SHELL ?? "/bin/sh" }), loadavg: () => [0, 0, 0], uptime: () => proc.uptime(), networkInterfaces: () => ({}), constants: { signals: {}, errno: {} } };
	const unsupported = (name) => new Proxy({}, { get(_, k) { if (k === "__esModule" || k === "then" || typeof k === "symbol") return undefined; return () => { throw Object.assign(new Error(`knode M1: ${name}.${String(k)} is not bridged yet`), { code: "ERR_KNODE_UNSUPPORTED" }); }; } });
	const builtins = {
		fs, "fs/promises": promises, path, "path/posix": path, util, buffer: { Buffer }, events: Object.assign(EventEmitter, { EventEmitter, default: EventEmitter, once: EventEmitter.once }), os, assert: assertMod.default ?? assertMod, url: urlMod, string_decoder: sdMod, crypto: cryptoMod, stream: streamMod.default ?? streamMod,
		timers, process: proc, module: { createRequire: (f) => makeRequire(path.dirname(abs(String(f).replace(/^file:\/\//, "")))), builtinModules: [] },
		perf_hooks: { performance: globalThis.performance, PerformanceObserver: class { observe() {} disconnect() {} }, monitorEventLoopDelay: () => ({ enable() {}, disable() {}, percentile: () => 0 }) },
		inspector: unsupported("inspector"), v8: { getHeapStatistics: () => ({ total_heap_size: 0, used_heap_size: 0, heap_size_limit: 128 << 20 }), setFlagsFromString() {} }, vm: unsupported("vm"), readline: unsupported("readline"),
		child_process: childProcess(), ...netHttp(), https: unsupported("https"), worker_threads: unsupported("worker_threads"), tty: { isatty: () => false },
	};

	// ---- CommonJS loader (node's resolution over the fetched view) ----
	const cache = new Map();
	const isFile = (p) => { const s = statOf(p, false); return typeof s !== "string" && s.isFile(); };
	const isDir = (p) => { const s = statOf(p, false); return typeof s !== "string" && s.isDirectory(); };
	const tryFile = (p) => { for (const x of [p, p + ".js", p + ".json", p + ".cjs", p + ".node"]) if (isFile(x)) return x; return null; };
	function tryDir(p) {
		if (!isDir(p)) return null;
		const pj = p + "/package.json";
		if (isFile(pj)) { const j = JSON.parse(fs.readFileSync(pj, "utf8")); let m = j.exports; if (m && typeof m === "object" && !Array.isArray(m)) m = m["."] ?? m; if (m && typeof m === "object") m = m.require ?? m.node ?? m.default ?? null; if (typeof m === "object" && m) m = m.default ?? null; const main = m ?? j.main; if (main) { const r = tryFile(path.resolve(p, main)) ?? tryIndex(path.resolve(p, main)); if (r) return r; } }
		return tryIndex(p);
	}
	const tryIndex = (p) => { for (const x of ["/index.js", "/index.json", "/index.cjs"]) if (isFile(p + x)) return p + x; return null; };
	function resolve(req, dir) {
		const name = req.startsWith("node:") ? req.slice(5) : req;
		if (Object.hasOwn(builtins, name) || Object.hasOwn(NATIVE, name)) return "builtin:" + name;
		if (req.startsWith("./") || req.startsWith("../") || req.startsWith("/") || req === "." || req === "..") { const p = path.resolve(dir, req); const r = tryFile(p) ?? tryDir(p); if (r) return r; }
		else for (let d = dir; ; d = path.dirname(d)) { if (path.basename(d) !== "node_modules") { const p = path.join(d, "node_modules", req); const r = tryFile(p) ?? tryDir(p); if (r) return r; } if (d === "/") break; }
		const e = new Error(`Cannot find module '${req}'\nRequire stack:\n- ${dir}`);
		throw Object.assign(e, { code: "MODULE_NOT_FOUND" });
	}
	function load(file) {
		if (file.startsWith("builtin:")) { const b = file.slice(8); return Object.hasOwn(builtins, b) ? builtins[b] : nsDefault(NATIVE[b]); }
		if (cache.has(file)) return cache.get(file).exports;
		const module = { id: file, filename: file, path: path.dirname(file), exports: {}, loaded: false, children: [], paths: [] };
		cache.set(file, module);
		try {
			if (file.endsWith(".json")) module.exports = JSON.parse(fs.readFileSync(file, "utf8"));
			else if (file.endsWith(".node")) throw new Error(`knode: native addon ${file} cannot load in the host isolate`);
			else { const f = mods[file]; if (!f) miss("module", file); run(f, module, file); }
		} catch (e) { cache.delete(file); throw e; }
		module.loaded = true;
		return module.exports;
	}
	function makeRequire(dir) { const r = (id) => load(resolve(String(id), dir)); r.resolve = (id) => { const x = resolve(String(id), dir); return x.startsWith("builtin:") ? x.slice(8) : x; }; r.cache = {}; r.main = undefined; return r; }
	function run(f, module, file) {
		const req = makeRequire(path.dirname(file));
		req.main = mainModule ?? module;
		return f.call(module.exports, module.exports, req, module, file, path.dirname(file), proc, con, Buffer, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, timers.setImmediate, timers.clearImmediate, globalThis, (spec) => esmImport(spec, file));
	}
	let mainModule;
	builtins["timers/promises"] = { setTimeout: (ms, v) => new Promise((r) => timers.setTimeout(() => r(v), ms)), setImmediate: (v) => new Promise((r) => timers.setTimeout(() => r(v), 0)) };
	// node:test (node-test.js), made on first import: a run that never imports it registers no beforeExit listener.
	let nodeTest = null;
	Object.defineProperty(builtins, "test", { enumerable: true, get: () => (nodeTest ??= makeNodeTest({
		write: (s) => out(1, s), inspect: (v) => util.inspect(v), assert: assertMod.default ?? assertMod, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
		setExitCode: (c) => { proc.exitCode = c; }, onBeforeExit: (fn) => proc.on("beforeExit", fn), now: () => performance.now(),
	})) });
	// ESM, as async factories (esm.ts): names are "node:x", "__knode/x", "__cjs/<path>" or a factory's.
	const esmCache = new Map();
	const nsOf = (o) => (o && o.__esModule ? o : Object.assign(Object.create(null), o, { default: o }));
	async function evalEsm(n, ref, spec) {
		if (n.startsWith("node:")) { const b = n.slice(5); return builtins[b] && !NATIVE[b] ? builtins[b] : nsDefault(NATIVE[b] ?? builtins[b]); }
		if (n.startsWith("__knode/")) return builtins[n.slice(8)];
		if (n.startsWith("__cjs/")) return load(n.slice(5));
		if (esmCache.has(n)) return esmCache.get(n).exports;
		const f = esmMods[n];
		if (!f) miss("esm", spec + "\0" + ref);
		const p = "/" + n;
		const module = { exports: {} };
		esmCache.set(n, module);
		const meta = { url: "file://" + p, filename: p, dirname: path.dirname(p), resolve: (sp) => metaResolve(sp, p), main: p === inp.entry.path };
		const r = (sp) => esmRequire(sp, p);
		const imp = (sp) => esmImport(sp, p);
		await f.call(undefined, module.exports, r, imp, meta, module, proc, con, Buffer, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, timers.setImmediate, timers.clearImmediate, globalThis, makeRequire(path.dirname(p)));
		// Later importers get a plain-data copy: sucrase's re-export getters share one closure, so every access
		// through them is a megamorphic keyed load (10x on a plotting library's render loops). Live rebinding of an exported
		// `let` after evaluation is not seen through the copy (importers inside a cycle keep the original).
		const ex = module.exports;
		if (ex && typeof ex === "object") {
			const fast = {};
			for (const k of Object.getOwnPropertyNames(ex)) { let v; try { v = ex[k]; } catch { continue; } fast[k] = v; }
			module.exports = fast;
		}
		return module.exports;
	}
	function esmRequire(spec, ref) {
		const n = inp.dyn?.[ref + "\0" + spec];
		if (!n) return load(resolve(String(spec), path.dirname(ref)));
		return evalEsm(n, ref, spec);
	}
	const esmImport = async (spec, ref) => {
		const s0 = String(spec);
		if (!inp.dyn?.[ref + "\0" + s0]) { const b = s0.replace(/^node:/, ""); if (builtins[b] || NATIVE[b]) return nsOf(NATIVE[b] ? nsDefault(NATIVE[b]) : builtins[b]); miss("esm", s0 + "\0" + ref); }
		return nsOf(await esmRequire(s0, ref));
	};
	const metaResolve = (sp, ref) => { const n = inp.dyn?.[ref + "\0" + sp]; if (n && !n.startsWith("node:") && !n.startsWith("__")) return "file:///" + n; if (n?.startsWith("node:")) return n; return "file://" + path.resolve(path.dirname(ref), sp); };
	const knode = { builtin: (b) => builtins[b], requireAbs: (p) => load(p), esmImport, metaResolve, isMain: (p) => p === inp.entry.path };
	return { proc, con, out, effects, misses, timers, knode, evalEsm, counts, flush, epoch: () => epoch, cut: () => cut, netUsed: () => netUsed, setFatal: (e) => { fatal ??= e; }, fatal: () => fatal, pending: () => pending, wait: () => (pending === 0 ? Promise.resolve() : new Promise((r) => (wake = r))), runMain() {
		const file = inp.entry.path;
		mainModule = { id: ".", filename: file, path: path.dirname(file), exports: {}, loaded: false, children: [], paths: [] };
		cache.set(file, mainModule);
		const f = mods[file];
		if (!f) miss("module", file);
		const v = run(f, mainModule, file);
		if (inp.entry.print) out(1, (typeof v === "string" ? v : util.inspect(v)) + "\n");
		mainModule.loaded = true;
		return mainModule;
	} };
}

function report(rt, e) {
	if (e instanceof Exit) return e.code;
	const s = e && e.stack ? e.stack : String(e);
	rt.out(2, `${s}\n\nNode.js v24.22.3 (knode: host V8)\n`);
	return 1;
}

/** CheckoutCache view (src/index.ts CheckoutCache): a read the host marked { ck: [pack, off, len] } is an immutable file of
 * the checkout `inp.ck.tree`; its bytes come from the pack this isolate fetches from Workers Cache (env.CK), never through
 * the VM DO. Packs stay in this isolate (module scope) for later attempts and sessions, bounded by CK_KEEP. */
const ckPacks = new Map();
let ckBytes = 0;
const CK_KEEP = 48 << 20;
async function ckFill(env, inp) {
	const tabs = [inp.fs?.read, ...(inp.layers ?? []).map((l) => l?.read)].filter(Boolean);
	// A marker names its tree (v.t: a dependency overlay, overlay.ts) or is the checkout's (inp.ck.tree).
	const treeOf = (v) => v.t ?? inp.ck?.tree;
	const want = new Set();
	for (const t of tabs) for (const v of Object.values(t)) if (v && typeof v === "object" && Array.isArray(v.ck)) { const tr = treeOf(v); if (!tr) throw new Error("knode: a CheckoutCache read without a tree"); want.add(tr + "/" + v.ck[0]); }
	const st = { packs: 0, bytes: 0, hits: 0, misses: 0, ms: 0, files: 0 };
	if (!want.size) return st;
	if (!env?.CK) throw new Error("knode: a CheckoutCache read without a CK binding");
	const t0 = performance.now();
	await Promise.all([...want].filter((k) => !ckPacks.has(k)).map(async (k) => {
		const r = await env.CK.fetch(`https://ck/checkout/${k}`);
		if (!r.ok) throw new Error(`knode: CheckoutCache ${k}: HTTP ${r.status}`);
		const b = new Uint8Array(await r.arrayBuffer());
		if ((r.headers.get("cf-cache-status") ?? "").toUpperCase() === "HIT") st.hits++; else st.misses++;
		st.packs++; st.bytes += b.length;
		// Evict only packs this run does not use (evicting a wanted one broke 10 compare slices, prod 2026-12-03).
		for (const [k0, v0] of ckPacks) { if (ckBytes + b.length <= CK_KEEP) break; if (want.has(k0)) continue; ckPacks.delete(k0); ckBytes -= v0.length; }
		ckPacks.set(k, b); ckBytes += b.length;
	}));
	for (const t of tabs) for (const [p, v] of Object.entries(t)) {
		if (!(v && typeof v === "object" && Array.isArray(v.ck))) continue;
		const b = ckPacks.get(treeOf(v) + "/" + v.ck[0]);
		if (!b) throw new Error(`knode: CheckoutCache pack ${v.ck[0]} evicted`);
		t[p] = b.subarray(v.ck[1], v.ck[1] + v.ck[2]); st.files++;
	}
	st.ms = +(performance.now() - t0).toFixed(1);
	return st;
}

/** ESM entry: one isolate per attempt (module instances are per isolate), node's globals swapped in for the run. */
export function makeEsmEntry(mods, entryName) {
	return class extends WorkerEntrypoint {
		async run(inp) {
			const t0 = performance.now();
			for (let i = 0; i < (inp.nChunks ?? 0); i++) Object.assign(inp.fs.read, await inp.view.chunk(i));
			const ck = await ckFill(this.env, inp);
			const rt = execute(mods, inp);
			const G = globalThis, keep = {};
			const over = { process: rt.proc, console: rt.con, global: G, setTimeout: rt.timers.setTimeout, clearTimeout: rt.timers.clearTimeout, setInterval: rt.timers.setInterval, clearInterval: rt.timers.clearInterval, setImmediate: rt.timers.setImmediate, clearImmediate: rt.timers.clearImmediate, __knode: rt.knode };
			const real = { setTimeout: G.setTimeout.bind(G) };
			for (const k of Object.keys(over)) { keep[k] = G[k]; try { Object.defineProperty(G, k, { value: over[k], writable: true, configurable: true }); } catch { G[k] = over[k]; } }
			const onRej = (ev) => { ev.preventDefault?.(); rt.setFatal(ev.reason); };
			G.addEventListener?.("unhandledrejection", onRej);
			let code = 0;
			try {
				await import("./" + entryName);
				if (rt.misses.size === 0) {
					for (let i = 0; i < 1e6 && !rt.fatal() && !rt.misses.size; i++) { await new Promise((r) => real.setTimeout(r, 0)); if (!rt.pending()) break; await rt.wait(); }
					if (rt.fatal() && !rt.misses.size) throw rt.fatal();
					if (!rt.misses.size) { rt.proc.emit("beforeExit", 0); code = rt.proc.exitCode ?? 0; rt.proc.emit("exit", code); }
				}
			} catch (e) {
				if (!rt.misses.size) code = report(rt, e);
			} finally {
				G.removeEventListener?.("unhandledrejection", onRej);
				for (const k of Object.keys(over)) { try { Object.defineProperty(G, k, { value: keep[k], writable: true, configurable: true }); } catch { G[k] = keep[k]; } }
			}
			const ms = +(performance.now() - t0).toFixed(1);
			if (rt.misses.size) { const c = rt.cut(); return { misses: [...rt.misses.values()], ms, effects: rt.effects.slice(0, c.n), counts: c.c, ck }; }
			return { code, effects: rt.effects, ms, counts: rt.counts(), ck };
		}
	};
}

export function makeEntry(mods, esmMods = {}, entryName = null) {
	return class extends WorkerEntrypoint {
		async run(inp) {
			const t0 = performance.now();
			for (let i = 0; i < (inp.nChunks ?? 0); i++) Object.assign(inp.fs.read, await inp.view.chunk(i));
			const ck = await ckFill(this.env, inp);
			try { Object.defineProperty(performance, "timeOrigin", { value: Date.now() - performance.now(), configurable: true }); } catch {}
			const rt = execute(mods, inp, esmMods);
			let code = 0;
			const onRej = (ev) => { ev.preventDefault?.(); rt.setFatal(ev.reason); };
			globalThis.addEventListener?.("unhandledrejection", onRej);
			try {
				if (entryName) await rt.evalEsm(entryName, inp.entry.path, inp.entry.path); else rt.runMain();
				if (rt.misses.size === 0) {
					// node's event loop: until no tracked timer is pending (microtasks drain between macrotasks).
					for (let i = 0; i < 1e6 && !rt.fatal() && !rt.misses.size; i++) { await new Promise((r) => RT.setTimeout(r, 0)); if (!rt.pending()) break; await rt.flush(); await Promise.race([rt.wait(), inp.bridge ? inp.bridge.idle() : new Promise(() => {})]); }
					if (rt.fatal()) throw rt.fatal();
					rt.proc.emit("beforeExit", 0);
					code = rt.proc.exitCode ?? 0;
					rt.proc.emit("exit", code);
				}
			} catch (e) {
				if (!rt.misses.size) code = report(rt, e);
			} finally { globalThis.removeEventListener?.("unhandledrejection", onRej); }
			const ms = +(performance.now() - t0).toFixed(1);
			if (rt.misses.size && rt.netUsed()) { const m = [...rt.misses.values()][0]; rt.misses.clear(); rt.out(2, `knode: a synchronous ${m.op} of ${m.path} was needed after the program opened sockets; it cannot be replayed. Run it again: the next run prefetches it.\n`); return { code: 70, effects: rt.effects, ms, counts: rt.counts(), learnMiss: m }; }
			if (rt.misses.size) { const c = rt.cut(); return { misses: [...rt.misses.values()], ms, effects: rt.effects.slice(0, c.n), counts: c.c, ck }; }
			return { code, effects: rt.effects, ms, counts: rt.counts(), ck };
		}
	};
}
