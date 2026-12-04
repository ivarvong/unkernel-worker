// SPDX-License-Identifier: MIT
// repack64 on Workers + R2. One repack64.wasm run per request, at most one per isolate at a time (MUTEX), in one
// fresh WebAssembly.Memory({ maximum: 1024 }) = 64 MiB hard cap. Not reused: wasi-libc sbrk grows from the current
// memory end, so a reused memory climbs by the heap size every run (measured: 767 -> 1024 pages, then rc 70).
// The guest sees a virtual tree: /src (source .pack/.idx, read through the cached PackBlocks entrypoint), /work and
// /out (R2 objects under repack64/<job>/). Routes (Bearer RUN_TOKEN, fail closed):
//   PUT  /r64/<job>/src/<file>           stream a source file into R2 (content-length required)
//   PUT  /r64/<job>/src/refs.txt         ref tips for GC (40-hex oid per line, at most 8 MiB)
//   POST /r64/<job>/plan[?gc=1]          repack64 plan /src /work [--gc /src/refs.txt]: gc=1 drops objects unreachable from refs.txt
//   POST /r64/<job>/plan/scan/<i>/<K>    repack64 plan-scan /src /work i K (K 2..64): pass 1 of plan for slice i of K, run
//                                        in Durable Object BucketShard "<job>-p<i>", so the K slices get separate isolates and block caches
//   POST /r64/<job>/plan/merge/<K>       repack64 plan-merge /src /work K: pass 2 over the K slices' runs (same b*.desc as plan)
//   POST /r64/<job>/bucket/<from>/<to>   repack64 bucket /work from to, run in Durable Object BucketShard
//                                        "<job>-<from>" (?shard=<n> picks "<job>-s<n>") so parallel buckets get separate isolates
//   POST /r64/<job>/assemble             repack64 assemble /work /out   (/out/tmp.pack via R2 multipart, /out/tmp.idx)
//   GET  /r64/<job>/out/<file>           stream an output object
// Bounds: block cache 36 MiB (LRU, 256 KiB blocks); a forward-sequential reader prefetches the next RA = 16 blocks
// (4 MiB); /work files (always read front to back) prefetch on open, plus their next 8 numbered siblings; at most
// PF_MAX = 24 prefetched blocks (6 MiB) in flight per isolate per class (source / work), so work-file streams cannot
// starve the source scan; assemble (reads /work once, front to back) gets 64 work blocks in flight, RA = 32 for /work and a
// 24 MiB cache, so isolate memory stays about where it was (wasm 48 + cache 24 + in flight 16 + write parts 24 MiB); in plan and assemble runs, /work blocks behind a forward reader are dropped from the cache (read once); write buffers flush 8 MiB R2 multipart parts, at most
// PARTS_INFLIGHT = 2 uploading per file; in-memory files
// (idx, small text) 64 MiB total else EFBIG; stdout/stderr 64 KiB each (truncated).
import { WorkerEntrypoint, DurableObject } from "cloudflare:workers";
import wasmModule from "./repack64.wasm";

let ISOLATE = ""; let BORN = 0;   // set on the first request (no random values in global scope)
let RUNS = 0;
const MAX_PAGES = 1024;
let MUTEX = Promise.resolve();

const BLK = 256 << 10, CACHE_BUDGET = 36 << 20, PART = 8 << 20, RA = 16, PARTS_INFLIGHT = 2, MEMFILE_BUDGET = 64 << 20, OUT_MAX = 64 << 10;
const cache = new Map(); let cacheBytes = 0;
const inflight = new Map();
let cacheBudget = CACHE_BUDGET, pfMaxWork = 24;   // set per run (runs are serialized per isolate by MUTEX); assemble changes both
const BUNDLE_MAX = 32 << 20;   // plan's desc bundle held in JS until the run ends (neon: 8.7 MB)
const PF_MAX = 24, PF_MAX_ASM_WORK = 64, RA_ASM_WORK = 32, CACHE_BUDGET_ASM = 24 << 20; const pfInflight = { src: 0, work: 0 };   // prefetched blocks in flight per class (6 MiB each); beyond it a prefetch is skipped
const stats = () => ({ blkHit: 0, blkMiss: 0, blkBytes: 0, r2Puts: 0, r2Parts: 0, r2Gets: 0, cachedFetch: 0, cfHit: 0, readAhead: 0, pfSkip: 0, evictBehind: 0,
	// blocking block waits by class: cold = no fetch in flight, late = prefetch in flight but not yet arrived; [count, ms]
	wSrcCold: [0, 0], wSrcLate: [0, 0], wWorkCold: [0, 0], wWorkLate: [0, 0] });

class Exit { constructor(c) { this.code = c; } }
const E = { BADF: 8, NOENT: 44, IO: 29, INVAL: 28, FBIG: 22, ISDIR: 31 };

function auth(req, env) {
	const t = env.RUN_TOKEN;
	return typeof t === "string" && t.length >= 16 && req.headers.get("authorization") === `Bearer ${t}`;
}
const json = (o, s = 200) => new Response(JSON.stringify(o) + "\n", { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Workers Caching sits in front of this entrypoint (cloudflare.config.ts); source blocks are immutable per job. */
export class PackBlocks extends WorkerEntrypoint {
	async fetch(req) {
		// the block size is part of the URL (the cache key), so a BLK change can never serve a block of another size
		const u = new URL(req.url), key = decodeURIComponent(u.pathname.slice(1)), b = Number(u.searchParams.get("b"));
		if (Number(u.searchParams.get("s")) !== BLK) return new Response("block size\n", { status: 400, headers: { "cache-control": "no-store" } });
		if (!key.startsWith("repack64/") || !key.includes("/src/") || !Number.isInteger(b) || b < 0) return new Response("bad\n", { status: 400, headers: { "cache-control": "no-store" } });
		const o = await this.env.R.get(key, { range: { offset: b * BLK, length: BLK } });
		if (!o) return new Response("missing\n", { status: 404, headers: { "cache-control": "no-store" } });
		return new Response(o.body, { headers: { "cache-control": "public, max-age=86400, immutable", "content-type": "application/octet-stream" } });
	}
}
/** One bucket run per request in its own Durable Object, so N parallel bucket requests get up to N isolates
 *  (stateless requests from one client measured 4-7 isolates for 64 requests, 2026-12-03). Stores nothing. */
export class BucketShard extends DurableObject {
	async fetch(req) {
		const { job, argv } = await req.json();
		const ex = this.ctx.exports ?? null;
		if (!ex || !ex.PackBlocks) return json({ code: 70, stderr: "BucketShard: ctx.exports.PackBlocks missing" }, 500);
		const tq = Date.now();
		const res = await locked(() => runWasm(this.env, ex, job, argv));
		return json({ ...res, queuedMs: Date.now() - tq - res.ms, colo: req.cf?.colo ?? null, shard: req.headers.get("x-shard") }, res.code === 0 ? 200 : 500);
	}
}
export class VM extends DurableObject { async fetch() { return new Response("unkernel VM is not served by this version (repack64)\n", { status: 410 }); } }

// Block fetch retry policy. A fetch can stall for minutes (measured 2026-12-04: neon plan w9n1, 79 waits on in-flight
// blocks = 244 s of a 262 s plan; g1g assemble, /work block b163.k01n04.part#3 timed out on 4 of 4 tries). Each attempt
// has its own timeout (3/6/12/24/24/24 s; PackBlocks fetches are aborted, R2 binding gets cannot be), then a backoff
// of 100/400/1600/3200/3200 ms x jitter [0.5, 1.5). Worst case per block: 93 s of timeouts + at most 12.75 s of
// backoff. After try 6 the read fails: the guest gets EIO, the run exits non-zero (fail closed, no output), and
// io.blockFail records the key, block and error of each try, so the caller can tell a transient stall from a bug.
const BLK_TRIES = 6, blkTimeout = (a) => 3000 * 2 ** Math.min(a - 1, 3), blkBackoff = (a) => 100 * 4 ** Math.min(a - 1, 3) * (0.5 + Math.random());
const BLKFAIL_MAX = 8;   // failure records kept per run
async function getBlock(env, ex, key, size, b, st, viaCache) {
	const k = key + "#" + b, hit = cache.get(k);
	if (hit) { cache.delete(k); cache.set(k, hit); st.blkHit++; return hit; }
	let p = inflight.get(k);
	if (!p) {
		p = (async () => {
			let d; const want = Math.min(BLK, size - b * BLK), errs = [];
			for (let attempt = 1; ; attempt++) {
			const ac = new AbortController(), tmo = blkTimeout(attempt); let timer;
			try {
			const t = new Promise((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new Error(`block timeout ${tmo} ms ${key}#${b}`)); }, tmo); });
			d = await Promise.race([t, (async () => {
				if (viaCache) {
					st.cachedFetch++;
					const r = await ex.PackBlocks.fetch(new Request(`https://repack64.internal/${encodeURIComponent(key)}?b=${b}&s=${BLK}`, { signal: ac.signal }));
					if (!r.ok) throw new Error(`PackBlocks ${r.status} ${key}#${b}`);
					if ((r.headers.get("cf-cache-status") ?? "").toUpperCase() === "HIT") st.cfHit++;
					return new Uint8Array(await r.arrayBuffer());
				}
				st.r2Gets++;
				const o = await env.R.get(key, { range: { offset: b * BLK, length: Math.min(BLK, size - b * BLK) } });
				if (!o) throw new Error(`R2 missing ${key}`);
				return new Uint8Array(await o.arrayBuffer());
			})()]);
			clearTimeout(timer);
			// a short or long body would shift every later byte of the file: never cache it
			if (d.length !== want) throw new Error(`block length ${d.length} != ${want} ${key}#${b}`);
			if (attempt > 1) st.recovered = (st.recovered ?? 0) + 1;
			break;
			} catch (e) {
				clearTimeout(timer); const m = String(e && e.message || e).slice(0, 160);
				if (m.startsWith("block timeout")) st.timeouts = (st.timeouts ?? 0) + 1;
				if ((st.retryErr ?? []).length < 5) st.retryErr = [...(st.retryErr ?? []), m];
				errs.push(m);
				if (attempt >= BLK_TRIES) {
					st.blockFailed = (st.blockFailed ?? 0) + 1;
					if ((st.blockFail ?? []).length < BLKFAIL_MAX) st.blockFail = [...(st.blockFail ?? []), { key: key.split("/").slice(2).join("/"), b, tries: attempt, errs }];
					throw new Error(`block failed after ${attempt} tries: ${m}`);
				}
				st.retries = (st.retries ?? 0) + 1; await new Promise((r) => setTimeout(r, blkBackoff(attempt)));
			}
			}
			st.blkMiss++; st.blkBytes += d.length;
			cache.set(k, d); cacheBytes += d.length;
			for (const [ok, ov] of cache) { if (cacheBytes <= cacheBudget) break; cache.delete(ok); cacheBytes -= ov.length; }
			return d;
		})().finally(() => inflight.delete(k));
		inflight.set(k, p);
	}
	return p;
}

/** Run repack64.wasm with argv under the 64 MiB memory; virtual FS over R2 for job `job`. */
async function runWasm(env, ex, job, argv) {
	if (!ISOLATE) { ISOLATE = crypto.randomUUID().slice(0, 8); BORN = Date.now(); }
	const MEM = new WebAssembly.Memory({ initial: 723, maximum: MAX_PAGES });   // zeroed by construction
	const prefix = `repack64/${job}`, st = stats(), planLike = argv[1].startsWith("plan"), asm = argv[1] === "assemble", dropBehind = planLike || asm, out = { 1: [], 2: [] }, outN = { 1: 0, 2: 0 };
	const enc = new TextEncoder(), dec = new TextDecoder();
	let memFileBytes = 0;
	const u8 = () => new Uint8Array(MEM.buffer), dv = () => new DataView(MEM.buffer);
	const fds = new Map(); let nextFd = 4; const renames = [];
	const keyOf = (p) => prefix + (p.startsWith("/") ? p : "/" + p);
	const isMem = (p) => p.endsWith(".idx") && p.startsWith("/out/") || /\/(packs|packdir)\.txt$/.test(p);
	const sizes = new Map(); // key -> size of objects written in this run
	const pending = new Map(); // key -> in-flight put of a closed file (bounded by the files the run writes)
	// plan's 256 small b*.desc files go into one R2 object + index (desc.bundle, desc.index.json) instead of 256 puts
	// (measured 2026-12-04: plan waited 7.4 s of 14 s on puts/deletes); bounded by BUNDLE_MAX, beyond it plain puts
	const bundleKey = keyOf("/work/desc.bundle"), bundleIdxKey = keyOf("/work/desc.index.json"), isDesc = (k) => /\/work\/b\d{3}\.desc$/.test(k);
	let listed = false; const workPrefix = keyOf("/work") + "/";
	const bundle = []; let bundleBytes = 0; let bidx = null;   // bidx: key -> [off, size] of a bundled desc (non-plan runs)
	async function headSize(key) { if (pending.has(key)) await pending.get(key); if (bidx && bidx[key]) return bidx[key][1]; if (sizes.has(key)) return sizes.get(key);
		if (listed && key.startsWith(workPrefix)) return -1;   // /work was listed at run start and every write/unlink since updates sizes
		const h = await env.R.head(key); return h ? h.size : -1; }
	// R2 list under 64+ parallel bucket starts can fail with 10058 "Reduce your concurrent request rate" (measured
	// 2026-12-04, z2): 4 tries, 200/800/3200 ms + jitter, then the run fails
	async function retry(fn) { for (let i = 1; ; i++) { try { return await fn(); } catch (e) { if (i >= 4) throw e; st.retries = (st.retries ?? 0) + 1; await new Promise((r) => setTimeout(r, 200 * 4 ** (i - 1) * (0.5 + Math.random()))); } } }
	async function listSizes(dir) { let cur; do { const l = await retry(() => env.R.list({ prefix: keyOf(dir) + "/", cursor: cur })); for (const o of l.objects) sizes.set(o.key, o.size); cur = l.truncated ? l.cursor : undefined; } while (cur); }
	const str = (p, n) => dec.decode(u8().subarray(p, p + n));
	const iovs = (ip, n) => { const d = dv(), a = []; for (let i = 0; i < n; i++) a.push([d.getUint32(ip + 8 * i, true), d.getUint32(ip + 8 * i + 4, true)]); return a; };
	function gather(ip, n) { const v = iovs(ip, n); let t = 0; for (const [, l] of v) t += l; const b = new Uint8Array(t); let o = 0; const m = u8(); for (const [p, l] of v) { b.set(m.subarray(p, p + l), o); o += l; } return b; }
	function scatter(ip, n, data) { const v = iovs(ip, n), m = u8(); let o = 0; for (const [p, l] of v) { const k = Math.min(l, data.length - o); if (k <= 0) break; m.set(data.subarray(o, o + k), p); o += k; } return o; }
	const want = (ip, n) => iovs(ip, n).reduce((a, [, l]) => a + l, 0);

	// read `len` bytes at `off` of read-file f; sync when all blocks cached, else a Promise
	function readAt(f, off, len) {
		len = Math.max(0, Math.min(len, f.size - off)); if (!len) return new Uint8Array(0);
		if (f.whole) return readAt(f.whole, f.base + off, len);   // a bundled desc: a window [base, base+size) of desc.bundle
		const b0 = Math.floor(off / BLK), b1 = Math.floor((off + len - 1) / BLK), parts = [];
		// forward-sequential access: up to 4 read streams per file (e.g. idx oid + offset tables, pack scan + delta-base
		// jumps); a read that starts in or right after a stream's last block continues it. Once a stream has crossed 2 block
		// boundaries it prefetches the next RA blocks (one object spanning a boundary, e.g. in a bucket run, does not).
		const sv = f.streams ?? (f.streams = []), si = sv.findIndex((x) => b0 >= x.b && b0 <= x.b + 1);
		// streams are kept in use order (last = most recent), so short back-jumps to delta bases do not evict the main scan
		let x; if (si >= 0) { x = sv.splice(si, 1)[0]; if (b1 > x.b) x.n += b1 - x.b; x.b = b1; } else { x = { b: b1, n: 0 }; if (sv.length >= 4) sv.shift(); }
		sv.push(x);
		const seq = x.n >= 2;
		const ra = asm && !f.viaCache ? RA_ASM_WORK : RA;
		if (seq || !f.viaCache) for (let b = b1 + 1, nb = Math.ceil(f.size / BLK); b <= b1 + ra && b < nb; b++) pf(f.key, f.size, b, f.viaCache);
		// plan's /work files (po/oi/nh runs) and assemble's (parts, ents, runs) are read once front to back: keep one block behind the cursor, drop older ones
		// so they do not push source blocks (delta-base back-jumps) out of the LRU. A later re-read just refetches from R2.
		if (dropBehind && !f.viaCache && b0 - 1 > (f.ev ?? 0)) { for (let b = f.ev ?? 0; b < b0 - 1; b++) { const k = f.key + "#" + b, c = cache.get(k); if (c) { cache.delete(k); cacheBytes -= c.length; st.evictBehind++; } } f.ev = b0 - 1; }
		let missing = false;
		for (let b = b0; b <= b1; b++) { const c = cache.get(f.key + "#" + b); if (!c) { missing = true; break; } parts.push(c); }
		const assemble = (ps) => { if (ps.length === 1) { const s = off - b0 * BLK; return ps[0].subarray(s, s + len); } const r = new Uint8Array(len); let o = 0; for (let i = 0; i < ps.length; i++) { const s = i === 0 ? off - b0 * BLK : 0, e = Math.min(ps[i].length, s + len - o); r.set(ps[i].subarray(s, e), o); o += e - s; } return r; };
		if (!missing) { st.blkHit += parts.length; return assemble(parts); }
		return (async () => { const ps = []; for (let b = b0; b <= b1; b++) {
			const k = f.key + "#" + b, c = cache.get(k); if (c) { ps.push(c); continue; }
			const w = f.viaCache ? (inflight.has(k) ? st.wSrcLate : st.wSrcCold) : (inflight.has(k) ? st.wWorkLate : st.wWorkCold), t = Date.now();
			ps.push(await getBlock(env, ex, f.key, f.size, b, st, f.viaCache)); w[0]++; w[1] += Date.now() - t; }
			return assemble(ps); })();
	}
	// fire-and-forget block prefetch, bounded by PF_MAX blocks in flight across the isolate
	function pf(key, size, b, viaCache) {
		const k = key + "#" + b, cl = viaCache ? "src" : "work"; if (cache.has(k) || inflight.has(k)) return;
		if (pfInflight[cl] >= (cl === "work" ? pfMaxWork : PF_MAX)) { st.pfSkip++; return; }
		pfInflight[cl]++; st.readAhead++;
		getBlock(env, ex, key, size, b, st, viaCache).catch((e) => { st.err = String(e); }).finally(() => { pfInflight[cl]--; });
	}
	// /work files are always read front to back (runs, descs, bucket parts): on open, prefetch the first blocks of this
	// file and of the next 8 numbered siblings (b001.part -> b002..b009.part), whose sizes are known from the run's list
	function openAhead(key, size) {
		const m = /^(.*\D)(\d{3,4}|(?<=\.k)\d{2})((?:n\d{2})?\.\w+)?$/.exec(key);   // b001.part, nh0004, b164.k03n49.part
		const files = [[key, size]];
		if (m) for (let i = 1; i <= 8; i++) { const k2 = m[1] + String(+m[2] + i).padStart(m[2].length, "0") + (m[3] ?? ""); if (sizes.has(k2) && !pending.has(k2)) files.push([k2, sizes.get(k2)]); }   // never a sibling whose put is in flight
		for (const [k, sz] of files) for (let b = 0; b < Math.min(4, Math.ceil(sz / BLK)); b++) pf(k, sz, b, false);
	}
	async function flushParts(f, final) {
		while (f.bufLen >= PART || (final && f.bufLen > 0 && f.mp)) {
			const n = final && f.bufLen < PART ? f.bufLen : PART, chunk = new Uint8Array(n); let o = 0;
			while (o < n) { const c = f.buf[0], k = Math.min(c.length, n - o); chunk.set(c.subarray(0, k), o); o += k; if (k === c.length) f.buf.shift(); else f.buf[0] = c.subarray(k); }
			f.bufLen -= n;
			if (!f.mp) f.mp = await env.R.createMultipartUpload(f.key);
			while (f.up.length >= PARTS_INFLIGHT) await f.up.shift();
			const pn = ++f.pn; f.up.push(f.mp.uploadPart(pn, chunk).then((r) => { f.parts[pn - 1] = r; })); st.r2Parts++;
		}
	}
	async function closeFile(f) {
		if (f.kind === "w") {
			if (f.mp) { await flushParts(f, true); await Promise.all(f.up); await f.mp.complete(f.parts); }
			else if (planLike && isDesc(f.key) && bundleBytes + f.bufLen <= BUNDLE_MAX) { bundle.push([f.key, f.buf, f.bufLen]); bundleBytes += f.bufLen; f.buf = []; }
			else {   // single put, not awaited here: a later open of the same key awaits it (pending); the run end awaits all
				const b = new Uint8Array(f.bufLen); let o = 0; for (const c of f.buf) { b.set(c, o); o += c.length; }
				f.buf = []; pending.set(f.key, env.R.put(f.key, b).then(() => { pending.delete(f.key); })); st.r2Puts++;
			}
			sizes.set(f.key, f.pos);
		} else if (f.kind === "m" && f.dirty) { await env.R.put(f.key, f.data.subarray(0, f.size)); st.r2Puts++; sizes.set(f.key, f.size); memFileBytes -= f.data.length; }
		else if (f.kind === "m") memFileBytes -= f.data.length;
	}
	// st.waitMs[syscall]: time the guest was suspended on I/O per syscall (the Worker clock advances only across I/O)
	st.waitMs = {};
	const S = (fn, name) => new WebAssembly.Suspending((...a) => {
		const r = fn(...a); if (!(r instanceof Promise)) return r;
		const t = Date.now(); return r.finally(() => { st.waitMs[name] = (st.waitMs[name] ?? 0) + Date.now() - t; });
	});
	const wrapErr = (fn) => (...a) => { try { const r = fn(...a); return r instanceof Promise ? r.catch((e) => { st.err = String(e && e.stack || e); return E.IO; }) : r; } catch (e) { if (e instanceof Exit) throw e; st.err = String(e && e.stack || e); return E.IO; } };

	const wasi = {
		args_sizes_get(c, s) { const d = dv(); d.setUint32(c, argv.length, true); d.setUint32(s, argv.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
		args_get(pv, pb) { const d = dv(), m = u8(); for (const a of argv) { d.setUint32(pv, pb, true); pv += 4; const e = enc.encode(a); m.set(e, pb); m[pb + e.length] = 0; pb += e.length + 1; } return 0; },
		environ_sizes_get(c, s) { const d = dv(); d.setUint32(c, 0, true); d.setUint32(s, 0, true); return 0; },
		environ_get() { return 0; },
		clock_time_get(id, prec, p) { dv().setBigUint64(p, BigInt(Math.round((id === 0 ? Date.now() : performance.now()) * 1e6)), true); return 0; },
		proc_exit(c) { throw new Exit(c); },
		fd_prestat_get(fd, p) { if (fd !== 3) return E.BADF; const d = dv(); d.setUint32(p, 0, true); d.setUint32(p + 4, 1, true); return 0; },
		fd_prestat_dir_name(fd, p) { if (fd !== 3) return E.BADF; u8()[p] = 47; return 0; },
		fd_fdstat_get(fd, p) {
			const f = fds.get(fd), d = dv(); const t = fd === 3 || (f && f.kind === "dir") ? 3 : fd <= 2 ? 2 : f ? 4 : -1;
			if (t < 0) return E.BADF;
			d.setUint8(p, t); d.setUint16(p + 2, 0, true); d.setBigUint64(p + 8, 0xffffffffffffffffn, true); d.setBigUint64(p + 16, 0xffffffffffffffffn, true); return 0;
		},
		fd_fdstat_set_flags() { return 0; },
		path_filestat_get: S(wrapErr((dirfd, lk, pp, pl, p) => {
			const path = "/" + str(pp, pl).replace(/^\/+/, "");
			const d = dv(); for (let i = 0; i < 64; i += 8) d.setBigUint64(p + i, 0n, true);
			if (["/src", "/work", "/out", "/"].includes(path.replace(/\/$/, "") || "/")) { d.setUint8(p + 16, 3); return 0; }
			return headSize(keyOf(path)).then((s) => { if (s < 0) return E.NOENT; d.setUint8(p + 16, 4); d.setBigUint64(p + 32, BigInt(s), true); return 0; });
		}), "path_filestat_get"),
		path_open: S(wrapErr((dirfd, lk, pp, pl, of, rb, ri, ff, fdp) => {
			const path = "/" + str(pp, pl).replace(/^\/+/, "").replace(/\/+$/, ""), key = keyOf(path), fd = nextFd++;
			const done = (f) => { fds.set(fd, f); dv().setUint32(fdp, fd, true); return 0; };
			if (of & 2 || ["/src", "/work", "/out"].includes(path)) return (async () => {
				const names = []; let cur;
				do { const l = await env.R.list({ prefix: key + "/", cursor: cur }); for (const o of l.objects) names.push(o.key.slice(key.length + 1)); cur = l.truncated ? l.cursor : undefined; } while (cur);
				return done({ kind: "dir", names: names.filter((n) => !n.includes("/")) });
			})();
			const write = (rb & 0x40n) !== 0n, creat = (of & 1) !== 0;
			if (write || creat) {
				if (isMem(path)) return done({ kind: "m", key, data: new Uint8Array(1 << 16), size: 0, pos: 0, dirty: true });
				return done({ kind: "w", key, buf: [], bufLen: 0, pos: 0, mp: null, parts: [], up: [], pn: 0 });
			}
			const viaCache = path.startsWith("/src/");
			if (bidx && bidx[key]) { const [b0, sz] = bidx[key], whole = { kind: "r", key: bundleKey, size: sizes.get(bundleKey), pos: 0, viaCache: false };
				for (let b = Math.floor(b0 / BLK); b <= Math.floor((b0 + Math.max(sz, 1) - 1) / BLK) && b < Math.floor(b0 / BLK) + 4; b++) pf(bundleKey, whole.size, b, false);
				return done({ kind: "r", key, size: sz, pos: 0, viaCache: false, base: b0, whole }); }
			return headSize(key).then(async (s) => {
				if (s < 0) return E.NOENT;
				if (isMem(path)) { const o = await env.R.get(key); const b = new Uint8Array(await o.arrayBuffer()); memFileBytes += b.length; return done({ kind: "m", key, data: b, size: b.length, pos: 0, dirty: false }); }
				if (!viaCache) openAhead(key, s);
				return done({ kind: "r", key, size: s, pos: 0, viaCache });
			});
		}), "path_open"),
		fd_readdir(fd, bp, bl, cookie, used) {
			const f = fds.get(fd); if (!f || f.kind !== "dir") return E.BADF;
			const m = u8(); let o = 0;
			for (let i = Number(cookie); i < f.names.length && o < bl; i++) {
				const nm = enc.encode(f.names[i]), h = new Uint8Array(24 + nm.length), hv = new DataView(h.buffer);
				hv.setBigUint64(0, BigInt(i + 1), true); hv.setBigUint64(8, BigInt(i + 1), true); hv.setUint32(16, nm.length, true); h[20] = 4; h.set(nm, 24);
				const k = Math.min(h.length, bl - o); m.set(h.subarray(0, k), bp + o); o += k;
			}
			dv().setUint32(used, o, true); return 0;
		},
		fd_seek(fd, off, wh, p) {
			const f = fds.get(fd); if (!f) return E.BADF;
			const size = f.kind === "w" ? f.pos : f.size;
			const np = (wh === 0 ? 0 : wh === 1 ? f.pos : size) + Number(off);
			if (np < 0 || (f.kind === "w" && np !== f.pos)) return E.INVAL;
			f.pos = np; dv().setBigUint64(p, BigInt(np), true); return 0;
		},
		fd_read: S(wrapErr((fd, ip, n, nr) => {
			const f = fds.get(fd); if (!f) return E.BADF;
			if (f.kind === "m") { const k = scatter(ip, n, f.data.subarray(f.pos, f.size)); f.pos += k; dv().setUint32(nr, k, true); return 0; }
			if (f.kind !== "r") return E.BADF;
			const fin = (d) => { const k = scatter(ip, n, d); f.pos += k; dv().setUint32(nr, k, true); return 0; };
			const r = readAt(f, f.pos, want(ip, n)); return r instanceof Promise ? r.then(fin) : fin(r);
		}), "fd_read"),
		fd_pread: S(wrapErr((fd, ip, n, off, nr) => {
			const f = fds.get(fd); if (!f) return E.BADF; off = Number(off);
			if (f.kind === "m") { dv().setUint32(nr, scatter(ip, n, f.data.subarray(Math.min(off, f.size), f.size)), true); return 0; }
			if (f.kind !== "r") return E.BADF;
			const fin = (d) => { dv().setUint32(nr, scatter(ip, n, d), true); return 0; };
			const r = readAt(f, off, want(ip, n)); return r instanceof Promise ? r.then(fin) : fin(r);
		}), "fd_pread"),
		fd_write: S(wrapErr((fd, ip, n, nw) => {
			const b = gather(ip, n);
			if (fd === 1 || fd === 2) { if (outN[fd] < OUT_MAX) { out[fd].push(b.subarray(0, OUT_MAX - outN[fd])); outN[fd] += b.length; } dv().setUint32(nw, b.length, true); return 0; }
			const f = fds.get(fd); if (!f) return E.BADF;
			if (f.kind === "m") return mput(f, b, f.pos, nw, true);
			if (f.kind !== "w") return E.BADF;
			f.buf.push(b); f.bufLen += b.length; f.pos += b.length; dv().setUint32(nw, b.length, true);
			return f.bufLen >= PART ? flushParts(f, false).then(() => 0) : 0;
		}), "fd_write"),
		fd_pwrite(fd, ip, n, off, nw) { const f = fds.get(fd); if (!f || f.kind !== "m") return E.BADF; return mput(f, gather(ip, n), Number(off), nw, false); },
		fd_close: S(wrapErr((fd) => { const f = fds.get(fd); if (!f) return E.BADF; fds.delete(fd); if (f.kind === "r" || f.kind === "dir") return 0; return closeFile(f).then(() => 0); }), "fd_close"),
		path_unlink_file: S(wrapErr((dirfd, pp, pl) => { const key = keyOf("/" + str(pp, pl).replace(/^\/+/, "")); sizes.delete(key); return env.R.delete(key).then(() => 0); }), "path_unlink_file"),
		path_rename(fd1, p1, l1, fd2, p2, l2) { renames.push(["/" + str(p1, l1).replace(/^\/+/, ""), "/" + str(p2, l2).replace(/^\/+/, "")]); return 0; },
	};
	function mput(f, b, off, nw, advance) {
		const end = off + b.length;
		if (end > f.data.length) {
			let cap = f.data.length; while (cap < end) cap *= 2;
			if (memFileBytes + cap - f.data.length > MEMFILE_BUDGET) return E.FBIG;
			const nd = new Uint8Array(cap); nd.set(f.data.subarray(0, f.size)); memFileBytes += cap - f.data.length; f.data = nd;
		}
		f.data.set(b, off); if (end > f.size) f.size = end; if (advance) f.pos = end; f.dirty = true;
		dv().setUint32(nw, b.length, true); return 0;
	}
	const imports = { env: { memory: MEM }, wasi_snapshot_preview1: {} };
	for (const im of WebAssembly.Module.imports(wasmModule)) if (im.kind === "function") imports.wasi_snapshot_preview1[im.name] = wasi[im.name] ?? (() => 52);
	const t0 = Date.now();
	if (argv[1] !== "plan") { await listSizes("/work"); listed = true; }   // one list instead of a head per bucket file
	if (argv[1] !== "plan" && sizes.has(bundleIdxKey)) { const ix = await retry(async () => { const o = await env.R.get(bundleIdxKey); if (!o) throw new Error("desc.index.json missing"); return o.json(); }); bidx = {}; for (const [k, off, n] of ix) bidx[k] = [off, n]; }
	cacheBudget = asm ? CACHE_BUDGET_ASM : CACHE_BUDGET; pfMaxWork = asm ? PF_MAX_ASM_WORK : PF_MAX;
	for (const [ok, ov] of cache) { if (cacheBytes <= cacheBudget) break; cache.delete(ok); cacheBytes -= ov.length; }
	// a reused job name would leave stale shard runs or b*.desc that a merge or bucket could pick up: fail closed
	if (argv[1] === "plan-scan" || argv[1] === "plan-merge") {
		const own = argv[1] === "plan-scan" ? keyOf(`/work/s${argv[4].padStart(2, "0")}.`) : null;
		const stale = own ? (await env.R.list({ prefix: own, limit: 1 })).objects.length > 0 || sizes.has(bundleIdxKey) : sizes.has(bundleIdxKey) || sizes.has(keyOf("/work/packs.txt"));
		if (stale) return { code: 73, trap: null, ms: 0, stdout: "", stderr: `${argv[1]}: ${keyOf("/work")}/ already has this step's output (job name reused)\n`, renames: [], peakPages: 0, maxPages: MAX_PAGES, io: st, isolate: ISOLATE };
	}
	if (argv[1] === "plan") {   // a reused job name would leave stale b*.part/.ent that assemble could pick up: fail closed
		const l = await env.R.list({ prefix: keyOf("/work") + "/", limit: 1 });
		if (l.objects.length) return { code: 73, trap: null, ms: 0, stdout: "", stderr: `plan: ${keyOf("/work")}/ is not empty (job name reused)\n`, renames: [], peakPages: 0, maxPages: MAX_PAGES, io: st, isolate: ISOLATE };
	}
	const inst = new WebAssembly.Instance(wasmModule, imports);
	let code = 0, trap = null;
	try { await WebAssembly.promising(inst.exports._start)(); }
	catch (e) { if (e instanceof Exit) code = e.code; else { trap = String(e && e.stack || e); code = 134; } }
	for (const [, f] of fds) if (f.kind === "w" || f.kind === "m") { try { await closeFile(f); } catch (e) { st.err = String(e); } }
	if (bundle.length) try {   // one object + its index; awaited, so the plan reply means both are durable
		const all = new Uint8Array(bundleBytes), ix = []; let o = 0;
		for (const [k, bufs, n] of bundle) { ix.push([k, o, n]); for (const c of bufs) { all.set(c, o); o += c.length; } }
		await env.R.put(bundleKey, all); await env.R.put(bundleIdxKey, JSON.stringify(ix)); st.r2Puts += 2; st.bundled = bundle.length;
	} catch (e) { st.err = String(e); code = code || 74; }
	try { await Promise.all(pending.values()); } catch (e) { st.err = String(e); code = code || 74; }
	const text = (fd) => { const all = new Uint8Array(out[fd].reduce((a, b) => a + b.length, 0)); let o = 0; for (const b of out[fd]) { all.set(b, o); o += b.length; } return dec.decode(all) + (outN[fd] > OUT_MAX ? `\n[truncated ${outN[fd] - OUT_MAX} B]` : ""); };
	return { code, trap, ms: Date.now() - t0, stdout: text(1), stderr: text(2), renames, peakPages: MEM.buffer.byteLength / 65536, maxPages: MAX_PAGES, io: st, isolate: ISOLATE, isolateRun: ++RUNS, isolateAgeMs: Date.now() - BORN };
}

function locked(fn) { const p = MUTEX.then(fn, fn); MUTEX = p.catch(() => {}); return p; }

export default {
	async fetch(req, env, ctx) {
		if (!auth(req, env)) return json({ error: "unauthorized" }, 401);
		const u = new URL(req.url), m = /^\/r64\/([a-z0-9-]{1,40})\/(.*)$/.exec(u.pathname);
		if (!m) return json({ error: "not found" }, 404);
		const [, job, rest] = m;
		let r;
		if (req.method === "PUT" && (r = /^src\/(pack-[0-9a-f]{40}\.(pack|idx)|refs\.txt)$/.exec(rest))) {
			const len = Number(req.headers.get("content-length")); if (!(len > 0)) return json({ error: "content-length required" }, 411);
			if (r[1] === "refs.txt" && len > 8 << 20) return json({ error: "refs.txt over 8 MiB" }, 413);
			const o = await env.R.put(`repack64/${job}/src/${r[1]}`, req.body); return json({ key: o.key, size: o.size });
		}
		// sources over the request body limit (git/git pack 327 MB -> 413): R2 multipart across requests, parts 5 MiB-100 MiB
		//   POST /r64/<job>/srcmp/<file>/create -> {uploadId}; PUT .../<uploadId>/<n> (n 1..1000) -> {part}; POST .../<uploadId>/complete [parts]
		if ((r = /^srcmp\/(pack-[0-9a-f]{40}\.(?:pack|idx))\/(create|([A-Za-z0-9._~-]{1,512})\/(complete|\d{1,4}))$/.exec(rest))) {
			const key = `repack64/${job}/src/${r[1]}`;
			if (req.method === "POST" && r[2] === "create") { const mp = await env.R.createMultipartUpload(key); return json({ uploadId: mp.uploadId }); }
			const mp = r[3] ? env.R.resumeMultipartUpload(key, r[3]) : null;
			if (mp && req.method === "POST" && r[4] === "complete") { const parts = await req.json(); const o = await mp.complete(parts); return json({ key: o.key, size: o.size }); }
			if (mp && req.method === "PUT" && +r[4] >= 1 && +r[4] <= 1000) {
				const len = Number(req.headers.get("content-length")); if (!(len > 0)) return json({ error: "content-length required" }, 411);
				return json({ part: await mp.uploadPart(+r[4], req.body) });
			}
			return json({ error: "not found" }, 404);
		}
		if (req.method === "GET" && (r = /^out\/([A-Za-z0-9.-]{1,80})$/.exec(rest))) {
			const o = await env.R.get(`repack64/${job}/out/${r[1]}`); if (!o) return json({ error: "missing" }, 404);
			return new Response(o.body, { headers: { "content-length": String(o.size), "cache-control": "no-store" } });
		}
		if (req.method !== "POST") return json({ error: "not found" }, 404);
		let argv;
		if (rest === "plan") argv = u.searchParams.get("gc") === "1" ? ["repack64", "plan", "/src", "/work", "--gc", "/src/refs.txt"] : ["repack64", "plan", "/src", "/work"];
		else if ((r = /^plan\/scan\/(\d{1,2})\/(\d{1,2})$/.exec(rest)) && +r[2] >= 2 && +r[2] <= 64 && +r[1] < +r[2]) argv = ["repack64", "plan-scan", "/src", "/work", String(+r[1]), String(+r[2])];
		else if ((r = /^plan\/merge\/(\d{1,2})$/.exec(rest)) && +r[1] >= 2 && +r[1] <= 64) argv = ["repack64", "plan-merge", "/src", "/work", String(+r[1])];
		else if (rest === "assemble") argv = ["repack64", "assemble", "/work", "/out"];
		else if ((r = /^bucket\/(\d{1,3})\/(\d{1,3})$/.exec(rest)) && +r[1] < +r[2] && +r[2] <= 256) argv = ["repack64", "bucket", "/work", r[1], r[2]];
		else if ((r = /^bucket\/(\d{1,3})\/sub\/(\d{1,2})\/(\d{1,2})$/.exec(rest)) && +r[1] < 256 && +r[3] >= 2 && +r[3] <= 64 && +r[2] < +r[3]) argv = ["repack64", "bucket", "/work", r[1], String(+r[1] + 1), r[2], r[3]];
		else return json({ error: "not found" }, 404);
		if (argv[1] === "bucket" || argv[1] === "plan-scan") {
			const sh = u.searchParams.get("shard"), name = argv[1] === "plan-scan" ? `${job}-p${argv[4]}` : sh && /^\d{1,3}$/.test(sh) ? `${job}-s${sh}` : argv.length > 5 ? `${job}-${argv[3]}-k${argv[5]}` : `${job}-${argv[3]}`;
			const stub = ctx.exports.BucketShard.get(ctx.exports.BucketShard.idFromName(name));
			const r = await stub.fetch(new Request("https://shard.internal/run", { method: "POST", body: JSON.stringify({ job, argv }), headers: { "x-shard": name } }));
			return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
		}
		const tq = Date.now();
		const res = await locked(() => runWasm(env, ctx.exports, job, argv));
		return json({ ...res, queuedMs: Date.now() - tq - res.ms, colo: req.cf?.colo }, res.code === 0 ? 200 : 500);
	},
};
