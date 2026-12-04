// SPDX-License-Identifier: MIT
// @ts-nocheck
// The WASI preview1 shim of wasm exec as one self-contained function, because it runs in two places: in a Worker
// Loader isolate, which gets it as source text (wasiRun.toString(), src/wasmexec.ts), and in the kernel's own
// isolate for wasm-native processes (src/native-wasi.ts). So it must not refer to anything outside its body:
// what it needs comes in as arguments. Plain JavaScript; the requests it sends are kwrun's wire format
// (tools/wasmexec/kwrun.c), whoever answers them.
//
// wasiRun(mod, { argv, environ, sys, memory, wholeCap }, zlib, createHash): instantiate `mod`, run its _start to the
// end, and resolve with { code, trap, calls, deferred, memBytes, ms, at }. sys(frame) -> reply sends one request.
// `memory` (optional): the run's memory, for a module whose memory was turned into the import env.memory
// (src/wasmexec.ts patchMemory), with a maximum so memory.grow past it fails. `wholeCap` (optional): the most bytes of
// small files held whole for this run (default: no cap).
export async function wasiRun(mod, { argv, environ, sys, memory = null, wholeCap = Infinity }, zlib, createHash) {
	const OP = { EXIT: 1, WRITEV: 2, READ: 3, PREAD: 4, PWRITE: 5, OPENAT: 6, CLOSE: 7, SEEK: 8, FSTAT: 9, FSTATAT: 10, GETDENTS: 11, MKDIRAT: 12, UNLINKAT: 13, RENAMEAT: 14, GETFL: 15, READLINKAT: 16, FTRUNCATE: 17, FSYNC: 18, BATCH: 19, CHMOD: 20, UTIMENS: 21, DUP: 22, SYMLINKAT: 23, LINKAT: 24, UMASK: 25 };
	// Linux errno -> WASI errno
	const EMAP = { 1: 63, 2: 44, 5: 29, 9: 8, 11: 6, 12: 48, 13: 2, 16: 10, 17: 20, 18: 75, 20: 54, 21: 31, 22: 28, 24: 33, 25: 59, 27: 22, 28: 51, 29: 70, 30: 69, 31: 34, 32: 64, 36: 37, 38: 52, 39: 55, 40: 32, 95: 58, 110: 73 };
	const werr = (r) => EMAP[-r] ?? 29;
	const ftype = (mode) => { switch (mode & 0o170000) { case 0o060000: return 1; case 0o020000: return 2; case 0o040000: return 3; case 0o100000: return 4; case 0o140000: return 6; case 0o120000: return 7; case 0o010000: return 6; default: return 0; } }; // a FIFO is a stream socket: wasi-libc's S_IFIFO is its S_IFSOCK
	class Exit { constructor(c) { this.code = c; } }
	const enc = new TextEncoder(), dec = new TextDecoder();
	// I/O chunk, bytes: the most a read, pread, write or pwrite moves per request (src/wasmexec.ts MAX_FRAME is 2 MiB).
	const MiB = 1048576, IOCH = MiB, WHOLE_CAP = wholeCap;
	const mibEnv = (k, d) => { const e = environ.find((x) => x.startsWith(k + "=")); const n = e ? Number(e.slice(k.length + 1)) : d; return Number.isFinite(n) && n >= 0 ? n : d; };

	function wasi(st) {
		const { sys } = st;
		let mem;
		const u8 = () => new Uint8Array(mem.buffer), dv = () => new DataView(mem.buffer);
		const str = (p, n) => dec.decode(u8().subarray(p, p + n));
		// request: header [u32 len][u32 op] + fixed u32/u64 fields + optional tail bytes
		const req = (op, fields, tail) => {
			const tl = tail ? tail.length : 0, fl = fields.reduce((a, f) => a + (typeof f === "bigint" ? 8 : 4), 0);
			const b = new Uint8Array(8 + fl + tl), v = new DataView(b.buffer);
			v.setUint32(0, 4 + fl + tl, true); v.setUint32(4, op, true);
			let o = 8; for (const f of fields) { if (typeof f === "bigint") { v.setBigUint64(o, f, true); o += 8; } else { v.setUint32(o, f >>> 0, true); o += 4; } }
			if (tail) b.set(tail, o);
			return b;
		};
		const cstr = (s) => { const e = enc.encode(s), b = new Uint8Array(e.length + 1); b.set(e); return b; };
		async function call(op, fields, tail) {
			await flushOut();
			return callRaw(op, fields, tail);
		}
		// Sequential read-ahead (env KWRA=1): after a full READ of a regular read-only file, the next READ of the same
		// size is sent at once, so the guest reads while the program computes. ra = { fd, p: pending reply | null,
		// left: bytes received but not yet given to the program }. Any other request first settles ra: it waits for the
		// pending reply and seeks the fd back over every byte the program has not consumed, so file positions are exact.
		const RA = st.environ.includes("KWRA=1");
		const raFiles = new Set();
		let ra = null;
		async function settleRa() {
			const a = ra; ra = null;
			let back = a.left ? a.left.length : 0;
			if (a.p) { const r = await a.p; if (r.ret > 0) back += r.data.length; }
			if (back) await callRaw(OP.SEEK, [a.fd, 1, BigInt(-back)]);
		}
		async function callRaw(op, fields, tail, bg) {
			if (ra && !bg) await settleRa();
			const t = performance.now();
			if (!st.firstSysAt) st.firstSysAt = Date.now();
			const r = await sys(req(op, fields, tail));
			st.calls++; if (!bg) st.sysMs += performance.now() - t;
			const v = new DataView(r.buffer, r.byteOffset, r.byteLength);
			return { ret: v.getInt32(0, true), data: r.subarray(4) };
		}
		// Deferred requests, in order: writes at an fd's offset as [fd, bytes], and the requests whose reply the program
		// does not wait for (close, times, mode, umask) as { op, body }. They are sent in one frame before any other
		// request (call), at OUT_MAX bytes, and at exit, so the guest sees every effect in program order.
		let out = [], outN = 0;
		const OUT_MAX = 256 << 10;
		// The first deferred request that failed is reported by the next fd_write, fd_close or fd_sync (any fd).
		let outErr = 0;
		const takeErr = () => { const e = outErr; outErr = 0; return e; };
		const defer = (op, fields, tail) => { const body = req(op, fields, tail).subarray(8); out.push({ op, body }); outN += body.length; st.deferred++; };
		async function flushOut() {
			if (!out.length) return 0;
			const q = out, parts = []; out = []; outN = 0;
			for (let i = 0; i < q.length;) { // consecutive writes become one WRITEV
				if (!Array.isArray(q[i])) { parts.push(q[i++]); continue; }
				let n = 0, j = i; while (j < q.length && Array.isArray(q[j])) n += 8 + q[j++][1].length;
				const b = new Uint8Array(n), v = new DataView(b.buffer); let o = 0;
				for (; i < j; i++) { const [fd, d] = q[i]; v.setUint32(o, fd, true); v.setUint32(o + 4, d.length, true); b.set(d, o + 8); o += 8 + d.length; }
				parts.push({ op: OP.WRITEV, body: b });
			}
			let ret = 0;
			if (parts.length === 1) ret = (await callRaw(parts[0].op, [], parts[0].body)).ret;
			else { // BATCH: repeated [u32 len][u32 op][body]; the reply is repeated [i32 ret][u32 plen][payload]
				const b = new Uint8Array(parts.reduce((a, x) => a + 8 + x.body.length, 0)), v = new DataView(b.buffer); let o = 0;
				for (const x of parts) { v.setUint32(o, x.body.length, true); v.setUint32(o + 4, x.op, true); b.set(x.body, o + 8); o += 8 + x.body.length; }
				const r = await callRaw(OP.BATCH, [], b), rv = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
				for (let p = 0; p + 8 <= r.data.length; p += 8 + rv.getUint32(p + 4, true)) { const x = rv.getInt32(p, true); if (x < 0) { ret = x; break; } }
			}
			if (ret < 0 && !outErr) outErr = ret;
			return ret;
		}
		// umask is kept here and sent (deferred) only before a request that creates something; the first call asks the guest.
		let hostMask = null, guestMask = null;
		const syncMask = () => { if (hostMask !== null && hostMask !== guestMask) { defer(OP.UMASK, [hostMask]); guestMask = hostMask; } };
		// fds this program opened: { mode, ff } from the open, so fd_fdstat_get needs no request.
		const fdinfo = new Map();
		// Read buffers. rbf: a regular file this program opened read-only. Nobody else holds that fd, so its offset lives
		// here (pos) and every refill is a PREAD of at least RB bytes: wasi-libc's stdio asks for 1 KiB at a time.
		// sb: bytes read ahead from any other fd (stdin, a pipe); returned to a seekable fd at exit or before a seek.
		const RB = 256 << 10, SB = 64 << 10;
		const rbf = new Map(), sb = new Map();
		async function rbRead(f, fd, ip, n, nr) {
			const want = iovLen(ip, n);
			if (!f.buf || f.pos < f.at || f.pos >= f.at + f.buf.length) {
				const r = await call(OP.PREAD, [fd, Math.max(Math.min(want, IOCH), RB), BigInt(f.pos)]);
				if (r.ret < 0) return werr(r.ret);
				f.buf = r.data; f.at = f.pos;
			}
			const k = scatter(ip, n, f.buf.subarray(f.pos - f.at)); f.pos += k;
			dv().setUint32(nr, k, true); return 0;
		}
		async function sbSettle(fd) { const l = sb.get(fd); if (!l) return; sb.delete(fd); await callRaw(OP.SEEK, [fd, 1, BigInt(-l.length)]); }
		// small read-only files the guest sent whole on open: fd -> { data, pos }
		const whole = new Map();
		const dirs = new Map(); // fd -> entries [{ino,type,name}]
		// s = 64-byte stat payload (kwrun.c statout) -> WASI filestat at p. WASI has no permission bits or owner: they
		// go in the 7 padding bytes after the filetype, as mode (12 bits) | uid (22) | gid (22), which wasi-libc ignores
		// and tools/wasmexec/kwcompat.c's stat calls read.
		const stat64 = (d, p, s) => {
			const sv = new DataView(s.buffer, s.byteOffset, 64), mode = sv.getUint32(16, true);
			d.setBigUint64(p, sv.getBigUint64(0, true), true); d.setBigUint64(p + 8, sv.getBigUint64(8, true), true);
			const ext = BigInt(mode & 0o7777) | BigInt(Math.min(sv.getUint32(20, true), 0x3fffff)) << 12n | BigInt(Math.min(sv.getUint32(28, true), 0x3fffff)) << 34n;
			d.setBigUint64(p + 16, BigInt(ftype(mode)) | ext << 8n, true);
			d.setBigUint64(p + 24, BigInt(sv.getUint32(24, true)), true); d.setBigUint64(p + 32, sv.getBigUint64(32, true), true);
			d.setBigUint64(p + 40, sv.getBigUint64(40, true), true); d.setBigUint64(p + 48, sv.getBigUint64(48, true), true); d.setBigUint64(p + 56, sv.getBigUint64(56, true), true);
		};
		const iovs = (p, n) => { const d = dv(), a = []; for (let i = 0; i < n; i++) a.push([d.getUint32(p + 8 * i, true), d.getUint32(p + 8 * i + 4, true)]); return a; };
		const scatter = (p, n, data) => { const a = iovs(p, n), m = u8(); let o = 0; for (const [q, l] of a) { const k = Math.min(l, data.length - o); if (k <= 0) break; m.set(data.subarray(o, o + k), q); o += k; } return o; };
		const iovLen = (p, n) => iovs(p, n).reduce((s, x) => s + x[1], 0);
		// bytes [at, at + len) of the iovec list, copied (len <= IOCH)
		const gatherAt = (p, n, at, len) => { const b = new Uint8Array(len), m = u8(); let o = 0, pos = 0; for (const [q, l] of iovs(p, n)) { const s0 = Math.max(at - pos, 0), k = Math.min(l - s0, len - o); if (s0 < l && k > 0) { b.set(m.subarray(q + s0, q + s0 + k), o); o += k; } pos += l; if (o >= len) break; } return b; };
		// fd 4 is kwrun's cwd, named by its absolute path (PWD) so wasi-libc's longest-prefix match sends absolute paths
		// under it to fd 4 and everything else to "/"; "." as a name made old wasi-libc resolve absolute paths against it.
		const pwd = (st.environ.find((e) => e.startsWith("PWD=")) ?? "PWD=.").slice(4);
		const preopen = { 3: "/", 4: st.environ.includes("KWDOT=1") ? "." : pwd };
		async function readAhead(fd, ip, n, want, nr) {
			if (ra && ra.fd !== fd) await settleRa();
			if (!ra) { await flushOut(); ra = { fd, p: null, left: null }; ra.p = callRaw(OP.READ, [fd, want], null, true); }
			let data = ra.left;
			if (!data) {
				const t = performance.now(); const r = await ra.p; st.sysMs += performance.now() - t; st.raWaits++;
				if (r.ret <= 0) { ra = null; if (r.ret < 0) return werr(r.ret); dv().setUint32(nr, 0, true); return 0; }
				data = r.data;
			}
			const k = scatter(ip, n, data);
			ra.left = k < data.length ? data.subarray(k) : null;
			ra.p = ra.left ? null : (data.length >= want ? callRaw(OP.READ, [fd, want], null, true) : null);
			if (!ra.p && !ra.left) ra = null;
			dv().setUint32(nr, k, true); return 0;
		}
		// Block cache for preads of regular files opened read-only (env KWRC=<block KiB>x<blocks>, e.g. 256x32; off by
		// default): a miss fetches one aligned block, LRU over all fds, dropped on close. Unsafe if another process writes
		// the file while it is open here (the cache would serve stale bytes); git packs and idx files are immutable.
		const rcEnv = (st.environ.find((e) => e.startsWith("KWRC=")) ?? "").slice(5).split("x").map(Number);
		const RCB = rcEnv[0] > 0 ? rcEnv[0] << 10 : 0, RCN = rcEnv[1] > 0 ? rcEnv[1] : 16;
		const rcFiles = new Set(), rc = new Map(); // key "fd:block" -> Uint8Array (short at EOF), Map order = LRU
		async function rcBlock(fd, b) {
			const k = fd + ":" + b, hit = rc.get(k);
			if (hit) { rc.delete(k); rc.set(k, hit); st.rcHits++; return hit; }
			const r = await call(OP.PREAD, [fd, RCB, BigInt(b) * BigInt(RCB)]);
			if (r.ret < 0) return r.ret;
			const d = r.data.slice(); st.rcMiss++;
			rc.set(k, d); if (rc.size > RCN) rc.delete(rc.keys().next().value);
			return d;
		}
		async function cachedPread(fd, ip, n, off, nr) {
			let want = iovLen(ip, n); const parts = []; let got = 0;
			while (want > 0) {
				const b = Math.floor(off / RCB), d = await rcBlock(fd, b);
				if (typeof d === "number") return werr(d);
				const s0 = off - b * RCB; if (s0 >= d.length) break;
				const k = Math.min(want, d.length - s0); parts.push(d.subarray(s0, s0 + k)); got += k; off += k; want -= k;
				if (d.length < RCB) break;
			}
			const all = parts.length === 1 ? parts[0] : (() => { const a = new Uint8Array(got); let o = 0; for (const x of parts) { a.set(x, o); o += x.length; } return a; })();
			dv().setUint32(nr, scatter(ip, n, all), true); return 0;
		}
		const rcDrop = (fd) => { if (!rcFiles.delete(fd)) return; for (const k of rc.keys()) if (k.startsWith(fd + ":")) rc.delete(k); };
		// Write mirror for files this program creates (env KWWM=<window MiB>, at most 16; off by default): a file opened
		// O_CREAT|O_EXCL for writing is new and private to this run, so every byte of it passed through fd_write/fd_pwrite
		// here; preads of it (index-pack re-reads the pack it is writing, one pread per object) are served from a window
		// of it: an LRU of 64 KiB blocks over all such files, KWWM MiB in total, so a file of any size stays inside the
		// budget. A block holds bytes [0, n) of itself, all written here; a pread any of whose bytes is not held goes to
		// the guest. Writes still go to the guest (deferred, in order, before that pread). A file's blocks are dropped on
		// close, truncate, read() or dup through the fd, and when any other open (by any path, O_TRUNC included) lands on
		// the same file (dev:ino from the open's stat; unknown stat drops every mirror).
		const WMB = 65536, WMWIN = Math.min(mibEnv("KWWM", 0), 16) * MiB, WMN = Math.floor(WMWIN / WMB);
		const wm = new Map(); // fd -> { len, pos, key: "dev:ino" }
		const wmLru = new Map(); // "fd:block" -> { d: Uint8Array(WMB), n }; Map order = LRU
		const inode = (sb) => { const v = new DataView(sb.buffer, sb.byteOffset, 16); return v.getBigUint64(0, true) + ":" + v.getBigUint64(8, true); };
		const wmDrop = (fd) => { if (!wm.delete(fd)) return; const p = fd + ":"; for (const k of wmLru.keys()) if (k.startsWith(p)) wmLru.delete(k); };
		function wmReopen(fd, key) { for (const [f, m] of wm) if (f !== fd && (key === "0:0" || m.key === key)) wmDrop(f); }
		function wmPut(fd, at, b) {
			const m = wm.get(fd); if (!m) return;
			const end = at + b.length;
			for (let blk = Math.floor(at / WMB); blk * WMB < end; blk++) {
				const k = fd + ":" + blk, base = blk * WMB, s0 = Math.max(at, base) - base, e0 = Math.min(end, base + WMB) - base;
				let x = wmLru.get(k);
				if (x && s0 > x.n) { wmLru.delete(k); x = undefined; }
				if (!x && s0 > 0) continue;
				if (x) wmLru.delete(k);
				else { x = { d: new Uint8Array(WMB), n: 0 }; if (wmLru.size >= WMN) wmLru.delete(wmLru.keys().next().value); }
				x.d.set(b.subarray(base + s0 - at, base + e0 - at), s0); x.n = Math.max(x.n, e0);
				wmLru.set(k, x);
			}
			m.len = Math.max(m.len, end);
		}
		function wmGet(fd, m, off, want) {
			const end = Math.min(off + want, m.len);
			if (off >= end) return new Uint8Array(0);
			const parts = [];
			for (let o = off; o < end;) {
				const blk = Math.floor(o / WMB), base = blk * WMB, x = wmLru.get(fd + ":" + blk), e0 = Math.min(end - base, WMB);
				if (!x || x.n < e0) return null;
				parts.push(x.d.subarray(o - base, e0)); o = base + e0;
			}
			for (let blk = Math.floor(off / WMB); blk * WMB < end; blk++) { const k = fd + ":" + blk, x = wmLru.get(k); wmLru.delete(k); wmLru.set(k, x); }
			if (parts.length === 1) return parts[0];
			const all = new Uint8Array(end - off); let o = 0; for (const x of parts) { all.set(x, o); o += x.length; } return all;
		}
		const S = (f) => { f.isAsync = true; return f; }; // wrapped in WebAssembly.Suspending by run()
		const imp = {
			args_sizes_get(c, s) { const d = dv(); d.setUint32(c, st.argv.length, true); d.setUint32(s, st.argv.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
			args_get(pv, pb) { const d = dv(), m = u8(); for (const a of st.argv) { d.setUint32(pv, pb, true); pv += 4; const e = enc.encode(a); m.set(e, pb); m[pb + e.length] = 0; pb += e.length + 1; } return 0; },
			environ_sizes_get(c, s) { const d = dv(); d.setUint32(c, st.environ.length, true); d.setUint32(s, st.environ.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
			environ_get(pv, pb) { const d = dv(), m = u8(); for (const a of st.environ) { d.setUint32(pv, pb, true); pv += 4; const e = enc.encode(a); m.set(e, pb); m[pb + e.length] = 0; pb += e.length + 1; } return 0; },
			clock_res_get(id, p) { dv().setBigUint64(p, 1000n, true); return 0; },
			clock_time_get(id, prec, p) { const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round((performance.now() + st.mono) * 1e6)); dv().setBigUint64(p, ns, true); return 0; },
			random_get(p, n) { for (let o = 0; o < n; o += 65536) crypto.getRandomValues(u8().subarray(p + o, p + Math.min(n, o + 65536))); return 0; },
			sched_yield() { return 0; },
			proc_exit(c) { throw new Exit(c); },
			fd_prestat_get(fd, p) { const n = preopen[fd]; if (n === undefined) return 8; const d = dv(); d.setUint32(p, 0, true); d.setUint32(p + 4, enc.encode(n).length, true); return 0; },
			fd_prestat_dir_name(fd, p, n) { const s = preopen[fd]; if (s === undefined) return 8; u8().set(enc.encode(s).subarray(0, n), p); return 0; },
			fd_write: S(async (fd, ip, n, nw) => {
				// Every fd: writes are kept in order and sent before any other request (call), at OUT_MAX, and at exit.
				// A write moves in chunks of at most IOCH.
				if (outErr) return werr(takeErr());
				const total = iovLen(ip, n);
				for (let o = 0; o < total; o += IOCH) {
					const b = gatherAt(ip, n, o, Math.min(IOCH, total - o));
					out.push([fd, b]); outN += b.length;
					const m = wm.get(fd); if (m) { const at = m.pos; m.pos += b.length; wmPut(fd, at, b); }
					if (outN >= OUT_MAX) { const r = await flushOut(); if (r < 0) return werr(takeErr()); }
				}
				dv().setUint32(nw, total, true); return 0;
			}),
			fd_pwrite: S(async (fd, ip, n, off, nw) => {
				const total = iovLen(ip, n); let done = 0;
				while (done < total) {
					const b = gatherAt(ip, n, done, Math.min(IOCH, total - done)), at = Number(off) + done;
					const r = await call(OP.PWRITE, [fd, 0, BigInt(at)], b); if (r.ret < 0) { if (done) break; return werr(r.ret); }
					wmPut(fd, at, b.subarray(0, r.ret)); done += r.ret;
					if (r.ret < b.length) break;
				}
				dv().setUint32(nw, done, true); return 0;
			}),
			fd_read: S(async (fd, ip, n, nr) => {
				const w = whole.get(fd), want = iovLen(ip, n);
				if (w) { const k = scatter(ip, n, w.data.subarray(w.pos)); w.pos += k; dv().setUint32(nr, k, true); return 0; }
				wmDrop(fd);
				if (RA && raFiles.has(fd) && want >= 65536) return readAhead(fd, ip, n, Math.min(want, IOCH), nr);
				const f = rbf.get(fd); if (f) return rbRead(f, fd, ip, n, nr);
				let d = sb.get(fd);
				if (!d) { const r = await call(OP.READ, [fd, Math.max(Math.min(want, IOCH), SB)]); if (r.ret < 0) return werr(r.ret); d = r.data; }
				const k = scatter(ip, n, d);
				if (k < d.length) sb.set(fd, d.subarray(k)); else sb.delete(fd);
				dv().setUint32(nr, k, true); return 0;
			}),
			fd_pread: S(async (fd, ip, n, off, nr) => {
				const w = whole.get(fd);
				if (w) { dv().setUint32(nr, scatter(ip, n, w.data.subarray(Number(off))), true); return 0; }
				if (rcFiles.has(fd)) return cachedPread(fd, ip, n, Number(off), nr);
				const m = wm.get(fd), want = Math.min(iovLen(ip, n), IOCH);
				const hit = m ? wmGet(fd, m, Number(off), want) : null;
				if (hit) { st.wmHits++; dv().setUint32(nr, scatter(ip, n, hit), true); return 0; }
				if (m) st.wmMiss++;
				const r = await call(OP.PREAD, [fd, want, off]);
				if (r.ret < 0) return werr(r.ret);
				dv().setUint32(nr, scatter(ip, n, r.data), true); return 0;
			}),
			fd_seek: S(async (fd, off, wh, p) => {
				const w = whole.get(fd);
				if (w) { const base = wh === 0 ? 0 : wh === 1 ? w.pos : w.data.length; const np = base + Number(off); if (np < 0) return 28; w.pos = np; dv().setBigUint64(p, BigInt(np), true); return 0; }
				const f = rbf.get(fd);
				if (f && wh !== 2) { const np = (wh === 0 ? 0 : f.pos) + Number(off); if (np < 0) return 28; f.pos = np; dv().setBigUint64(p, BigInt(np), true); return 0; }
				if (sb.has(fd)) { await flushOut(); await sbSettle(fd); }
				const r = await call(OP.SEEK, [fd, wh, off]); // wasi whence 0 SET 1 CUR 2 END == linux
				if (r.ret < 0) return werr(r.ret);
				const np = new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true);
				if (f) f.pos = Number(np);
				const m = wm.get(fd); if (m) m.pos = Number(np);
				dv().setBigUint64(p, np, true); return 0;
			}),
			fd_tell: S(async (fd, p) => { const w = whole.get(fd); if (w) { dv().setBigUint64(p, BigInt(w.pos), true); return 0; } const f = rbf.get(fd); if (f) { dv().setBigUint64(p, BigInt(f.pos), true); return 0; } if (sb.has(fd)) { await flushOut(); await sbSettle(fd); } const r = await call(OP.SEEK, [fd, 1, 0n]); if (r.ret < 0) return werr(r.ret); dv().setBigUint64(p, new DataView(r.data.buffer, r.data.byteOffset, 8).getBigUint64(0, true), true); return 0; }),
			fd_close(fd) { rcDrop(fd); wmDrop(fd); const wh = whole.get(fd); if (wh) st.wholeBytes -= wh.data.length; whole.delete(fd); dirs.delete(fd); raFiles.delete(fd); rbf.delete(fd); sb.delete(fd); fdinfo.delete(fd); defer(OP.CLOSE, [fd]); return outErr ? werr(takeErr()) : 0; },
			fd_filestat_get: S(async (fd, p) => { const w = whole.get(fd); if (w) { stat64(dv(), p, w.stat); return 0; } const r = await call(OP.FSTAT, [fd]); if (r.ret < 0) return werr(r.ret); stat64(dv(), p, r.data); return 0; }),
			fd_fdstat_get: S(async (fd, p) => {
				const d0 = dv();
				if (preopen[fd] !== undefined) { d0.setUint8(p, 3); d0.setUint16(p + 2, 0, true); d0.setBigUint64(p + 8, 0xffffffffffffffffn, true); d0.setBigUint64(p + 16, 0xffffffffffffffffn, true); return 0; }
				const w = whole.get(fd), fi = fdinfo.get(fd); let mode, fl = 0;
				if (fi) { mode = fi.mode; fl = (fi.ff & 1 ? 0o2000 : 0) | (fi.ff & 4 ? 0o4000 : 0); }
				else if (w) mode = new DataView(w.stat.buffer, w.stat.byteOffset, 64).getUint32(16, true);
				else { const r = await call(OP.GETFL, [fd]); if (r.ret < 0) return werr(r.ret); fl = r.ret; mode = new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true); }
				const d = dv(); d.setUint8(p, ftype(mode)); d.setUint8(p + 1, 0);
				d.setUint16(p + 2, (fl & 0o2000 ? 1 : 0) | (fl & 0o4000 ? 4 : 0), true);
				d.setBigUint64(p + 8, 0xffffffffffffffffn, true); d.setBigUint64(p + 16, 0xffffffffffffffffn, true); return 0;
			}),
			fd_fdstat_set_flags() { return 0; },
			fd_filestat_set_size: S(async (fd, n) => { wmDrop(fd); const r = await call(OP.FTRUNCATE, [fd, 0, n]); return r.ret < 0 ? werr(r.ret) : 0; }),
			fd_sync: S(async (fd) => { const r = await call(OP.FSYNC, [fd]); if (outErr) return werr(takeErr()); return r.ret < 0 ? werr(r.ret) : 0; }),
			fd_datasync: S(async (fd) => { const r = await call(OP.FSYNC, [fd]); return r.ret < 0 ? werr(r.ret) : 0; }),
			fd_advise() { return 0; },
			fd_readdir: S(async (fd, bp, bl, cookie, used) => {
				let ents = dirs.get(fd);
				if (!ents || cookie === 0n) {
					const r = await call(OP.GETDENTS, [fd]); if (r.ret < 0) return werr(r.ret);
					ents = []; const b = r.data, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
					for (let o = 0; o < b.length;) { const nl = v.getUint16(o + 10, true); ents.push({ ino: v.getBigUint64(o, true), type: b[o + 8], name: b.slice(o + 12, o + 12 + nl) }); o += 12 + nl; }
					dirs.set(fd, ents);
				}
				const DT = { 1: 6, 2: 2, 4: 3, 6: 1, 8: 4, 10: 7, 12: 6 };
				const tmp = []; let n = 0;
				for (let i = Number(cookie); i < ents.length && n < bl; i++) {
					const e = ents[i], h = new Uint8Array(24 + e.name.length), hv = new DataView(h.buffer);
					hv.setBigUint64(0, BigInt(i + 1), true); hv.setBigUint64(8, e.ino, true); hv.setUint32(16, e.name.length, true); h[20] = DT[e.type] ?? 0; h.set(e.name, 24);
					tmp.push(h); n += h.length;
				}
				const m = u8(); let o = 0; for (const h of tmp) { const k = Math.min(h.length, bl - o); m.set(h.subarray(0, k), bp + o); o += k; if (o >= bl) break; }
				dv().setUint32(used, o, true); return 0;
			}),
			path_open: S(async (dirfd, lk, pp, pl, of, rb, ri, ff, fdp) => {
				const rw = ((rb & 0x2n) || (rb & 0x4000n) ? 1 : 0) | (rb & 0x40n ? 2 : 0); // FD_READ | FD_READDIR -> read; FD_WRITE -> write
				if (of & 1) syncMask();
				const r = await call(OP.OPENAT, [dirfd, of, ff, rw || 1, lk, takeMode(0o666)], cstr(str(pp, pl)));
				if (r.ret < 0) return werr(r.ret);
				if (r.data.length >= 64) fdinfo.set(r.ret, { mode: new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true), ff });
				if ((r.data.length > 64 && st.wholeBytes + r.data.length - 64 <= WHOLE_CAP) || (r.data.length === 64 && (rw || 1) === 1 && (new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true) & 0o170000) === 0o100000 && Number(new DataView(r.data.buffer, r.data.byteOffset, 64).getBigUint64(32, true)) === 0))
					{ whole.set(r.ret, { stat: r.data.slice(0, 64), data: r.data.slice(64), pos: 0 }); st.wholeBytes += r.data.length - 64; }
				else if (RCB && (rw || 1) === 1 && r.data.length === 64 && (new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true) & 0o170000) === 0o100000) rcFiles.add(r.ret);
				if (!RA && !RCB && !whole.has(r.ret) && (rw || 1) === 1 && r.data.length === 64 && (new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true) & 0o170000) === 0o100000) rbf.set(r.ret, { pos: 0, buf: null, at: 0 });
				if (RA && (rw || 1) === 1 && r.data.length === 64 && (new DataView(r.data.buffer, r.data.byteOffset, 64).getUint32(16, true) & 0o170000) === 0o100000) raFiles.add(r.ret);
				const key = r.data.length >= 64 ? inode(r.data) : "0:0";
				if (wm.size) wmReopen(r.ret, key);
				if (WMN && (rw & 2) && (of & 5) === 5 && !(ff & 1) && key !== "0:0") wm.set(r.ret, { len: 0, pos: 0, key });
				dv().setUint32(fdp, r.ret, true); return 0;
			}),
			path_filestat_get: S(async (dirfd, lk, pp, pl, p) => { const r = await call(OP.FSTATAT, [dirfd, lk], cstr(str(pp, pl))); if (r.ret < 0) return werr(r.ret); stat64(dv(), p, r.data); return 0; }),
			path_create_directory: S(async (dirfd, pp, pl) => { syncMask(); const r = await call(OP.MKDIRAT, [dirfd, takeMode(0o777)], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_unlink_file: S(async (dirfd, pp, pl) => { const r = await call(OP.UNLINKAT, [dirfd, 0], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_remove_directory: S(async (dirfd, pp, pl) => { const r = await call(OP.UNLINKAT, [dirfd, 1], cstr(str(pp, pl))); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_rename: S(async (fd1, p1, l1, fd2, p2, l2) => { const a = enc.encode(str(p1, l1)), b = enc.encode(str(p2, l2)), t = new Uint8Array(a.length + b.length + 2); t.set(a); t.set(b, a.length + 1); const r = await call(OP.RENAMEAT, [fd1, fd2], t); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_symlink: S(async (tp, tl, dirfd, pp, pl) => { const a = enc.encode(str(tp, tl)), b = enc.encode(str(pp, pl)), t = new Uint8Array(a.length + b.length + 2); t.set(a); t.set(b, a.length + 1); const r = await call(OP.SYMLINKAT, [dirfd], t); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_link: S(async (fd1, lk, p1, l1, fd2, p2, l2) => { const a = enc.encode(str(p1, l1)), b = enc.encode(str(p2, l2)), t = new Uint8Array(a.length + b.length + 2); t.set(a); t.set(b, a.length + 1); const r = await call(OP.LINKAT, [fd1, fd2, lk], t); return r.ret < 0 ? werr(r.ret) : 0; }),
			path_readlink: S(async (dirfd, pp, pl, bp, bl, used) => { const r = await call(OP.READLINKAT, [dirfd], cstr(str(pp, pl))); if (r.ret < 0) return werr(r.ret); const k = Math.min(bl, r.data.length); u8().set(r.data.subarray(0, k), bp); dv().setUint32(used, k, true); return 0; }),
			path_filestat_set_times(dirfd, lk, pp, pl, at, mt, fl) { defer(OP.UTIMENS, [dirfd, lk, fl, 0, at, mt], cstr(str(pp, pl))); return 0; },
			fd_filestat_set_times(fd, at, mt, fl) { defer(OP.UTIMENS, [fd, 0, fl, 0, at, mt], cstr("")); return 0; },
			// Clock subscriptions (Go's runtime polls a clock at every GC and usleep): the earliest fires at once and advances
			// the monotonic offset by its relative timeout. fd subscriptions report ready; the proxied fds are blocking.
			poll_oneoff(inp, outp, n, neventsp) {
				const d = dv();
				const subs = Array.from({ length: n }, (_, i) => ({ at: inp + i * 48, tag: d.getUint8(inp + i * 48 + 8) }));
				const fds = subs.filter((x) => x.tag !== 0);
				const clocks = subs.filter((x) => x.tag === 0).map((x) => ({ ...x, ns: (d.getUint16(x.at + 40, true) & 1) === 1 ? 0n : d.getBigUint64(x.at + 24, true) }));
				const earliest = clocks.reduce((a, x) => (a === null || x.ns < a.ns ? x : a), null);
				const fire = fds.length > 0 ? fds : earliest === null ? [] : [earliest];
				if (fds.length === 0 && earliest !== null) st.mono += Number(earliest.ns) / 1e6;
				fire.forEach((x, i) => {
					const o = outp + i * 32;
					u8().fill(0, o, o + 32);
					d.setBigUint64(o, d.getBigUint64(x.at, true), true);
					d.setUint8(o + 10, x.tag);
				});
				d.setUint32(neventsp, fire.length, true);
				return 0;
			},
		};
		// "kwhost" imports: native host code for hot pure functions (node:crypto SHA-256, node:zlib deflate/inflate);
		// synchronous, they touch only wasm memory.
		// WASI's path_open and path_create_directory carry no mode: kwcompat.c's open and mkdir name it first (mode).
		let nextMode = -1;
		const takeMode = (d) => { const m = nextMode < 0 ? d : nextMode; nextMode = -1; return m; };
		const hashes = new Map(); let hid = 0;
		const host = {
			sha_new() { hashes.set(++hid, createHash("sha256")); return hid; },
			sha_update(h, p, n) { hashes.get(h).update(u8().subarray(p, p + n)); },
			sha_final(h, o) { u8().set(hashes.get(h).digest(), o); hashes.delete(h); },
			deflate(p, n, d, cap, level) { const z = zlib.deflateSync(u8().subarray(p, p + n), { level }); if (z.length > cap) return -1; u8().set(z, d); return z.length; },
			// tools/wasmexec/kwcompat.c: the mode calls WASI lacks; they return 0 or a negative Linux errno.
			chmod(p, n, mode) { defer(OP.CHMOD, [0, mode], cstr(str(p, n))); return 0; },
			fchmod(fd, mode) { defer(OP.CHMOD, [fd, mode], cstr("")); return 0; },
			mode(m) { nextMode = m & 0o7777; },
			// Measuring only (tools/wasmexec/rt/rt.c): 0 returns at once, 1 suspends (JSPI) and resumes in this isolate,
			// 2 also crosses to the Worker's isolate and back, 3 goes on to kwrun in the guest (an fstat of fd 3).
			ping: S(async (k) => {
				if (k === 1) { await Promise.resolve(); return 0; }
				if (k === 2) { const b = new Uint8Array(8); b[0] = 4; b[4] = 0xfe; b[5] = 0xff; await sys(b); return 0; }
				return (await callRaw(OP.FSTAT, [3])).ret;
			}),
			ping0() { return 0; },
			// Can this isolate compile a module it was not loaded with? 1 yes, 0 no (the reason goes to stderr).
			compiles(p, n) { try { new WebAssembly.Instance(new WebAssembly.Module(u8().slice(p, p + n)), {}); return 1; } catch (e) { const b = enc.encode("compile: " + String(e) + "\n"); out.push([2, b]); outN += b.length; return 0; } },
			umask: S(async (m) => {
				if (hostMask === null) { const r = await call(OP.UMASK, [m]); hostMask = guestMask = m; return r.ret; }
				const old = hostMask; hostMask = m; return old;
			}),
			// dup(old, -1) and dup2(old, new): the new fd shares the old one's offset, so it shares its host-side state too.
			dup: S(async (old, nfd) => {
				if (sb.has(old)) { await flushOut(); await sbSettle(old); }
				const r = await call(OP.DUP, [old, nfd]); if (r.ret < 0) return r.ret;
				for (const m of [whole, rbf, dirs, fdinfo]) { m.delete(r.ret); const v = m.get(old); if (v) m.set(r.ret, v); }
				sb.delete(r.ret); rcDrop(r.ret); raFiles.delete(r.ret); wmDrop(old); wmDrop(r.ret); // a dup's writes would bypass the mirror
				return r.ret;
			}),
			inflate(p, n, d, cap) { try { const z = zlib.inflateSync(u8().subarray(p, p + n)); if (z.length > cap) return -1; u8().set(z, d); return z.length; } catch { return -1; } },
		};
		const drain = async () => { if (ra && ra.p) { const p = ra.p; ra = null; await p; } for (const fd of sb.keys()) await sbSettle(fd); };
		return { imp, host, str, drain, setMem: (m) => { mem = m; }, flushOut };
	}

	// A module of tools/kwlibc is a Linux program, not a WASI one: it runs only as a wasm-native process.
	if (WebAssembly.Module.imports(mod).some((i) => i.module === "kw")) {
		const b = enc.encode(argv[0] + ": a Linux-ABI wasm program runs only as a wasm-native process (NATIVE_EXEC, bundled with the Worker)\n");
		const f = new Uint8Array(16 + b.length), v = new DataView(f.buffer); v.setUint32(0, 12 + b.length, true); v.setUint32(4, OP.WRITEV, true); v.setUint32(8, 2, true); v.setUint32(12, b.length, true); f.set(b, 16);
		await sys(f);
		return { code: 126, trap: null, calls: 1, deferred: 0, frames: 1, memBytes: 0, ms: { total: 0, sys: 0, compute: 0 }, at: { inst: 0, firstSys: Date.now() } };
	}
	const st = { argv, environ, sys, calls: 0, deferred: 0, sysMs: 0, raWaits: 0, rcHits: 0, rcMiss: 0, wmHits: 0, wmMiss: 0, wholeBytes: 0, firstSysAt: 0, mono: 0 };
	const w = wasi(st);
	const imports = memory ? { env: { memory } } : {};
	const trace = environ.includes("KWTRACE=1") ? [] : null;
	for (const im of WebAssembly.Module.imports(mod)) {
		if (im.kind !== "function") continue;
		imports[im.module] ??= {};
		const g = (im.module === "wasi_snapshot_preview1" && w.imp[im.name]) || (im.module === "kwhost" && w.host[im.name]) || (() => 52), name = im.name;
		let f = g;
		if (trace) f = g.isAsync ? Object.assign(async (...a) => { const r = await g(...a); if (trace.length >= 400) trace.shift(); trace.push(name + "(" + a.join(",") + (name.startsWith("path_") ? " " + JSON.stringify(w.str(...(name === "path_create_directory" || name === "path_unlink_file" || name === "path_remove_directory" || name === "path_readlink" || name === "path_rename" ? [a[1], a[2]] : [a[2], a[3]]))) : "") + ")=" + r); return r; }, { isAsync: true })
			: (...a) => { const r = g(...a); if (trace.length >= 400) trace.shift(); trace.push(name + "(" + a.join(",") + ")=" + r); return r; };
		if (f.isAsync) f = new WebAssembly.Suspending(f);
		imports[im.module][im.name] = f;
	}
	const t0 = performance.now();
	const inst = new WebAssembly.Instance(mod, imports);
	const mem = memory ?? inst.exports.memory;
	w.setMem(mem);
	const instAt = Date.now();
	let code = 0, trap = null;
	try { await WebAssembly.promising(inst.exports._start)(); }
	catch (e) { if (e instanceof Exit) code = e.code; else { trap = String(e && e.stack || e); code = 134; } }
	try { await w.drain(); await w.flushOut(); } catch {}
	if (trap) { try { const b = enc.encode("wasm trap: " + trap + "\n"), h = new Uint8Array(8 + b.length), v = new DataView(h.buffer); v.setUint32(0, 2, true); v.setUint32(4, b.length, true); h.set(b, 8);
		const f = new Uint8Array(8 + h.length), fv = new DataView(f.buffer); fv.setUint32(0, 4 + h.length, true); fv.setUint32(4, 2, true); f.set(h, 8); await sys(f); } catch {} }
	const total = performance.now() - t0;
	return { code, trap, trace, calls: st.calls, deferred: st.deferred, frames: st.calls, raWaits: st.raWaits, rcHits: st.rcHits, rcMiss: st.rcMiss, wmHits: st.wmHits, wmMiss: st.wmMiss, memBytes: mem.buffer.byteLength, ms: { total: Math.round(total), sys: Math.round(st.sysMs), compute: Math.round(total - st.sysMs) }, at: { inst: instAt, firstSys: st.firstSysAt } };
}
