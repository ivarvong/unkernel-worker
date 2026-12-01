// SPDX-License-Identifier: MIT
// Static git mirrors in R2 (docs: README "Git mirror"). A guest prepares a repository once (clone --mirror,
// repack, update-server-info, bundle) and uploads the files through the upload sink below; the cached
// GitMirror entrypoint then serves them as a "dumb HTTP" repository and as a bundle for --bundle-uri.
// No per-clone compute beyond the cache. Off unless MIRROR=1.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { NetConnection, NetConnectionEvents } from "../unkernel/js/core/net.ts";

/** The guest's upload address (plain HTTP/1.1 PUT, one request per connection). */
export const MIRROR_SINK_ADDR = "192.0.2.82";
/**
 * The guest's read address: plain HTTP/1.1 GET/HEAD /git/<host>/<org>/<repo>.git/<file>, keep-alive, answered by the
 * cached GitMirror entrypoint inside this Worker (Workers Cache, then R2). No external round trip, no TLS in the guest.
 */
export const MIRROR_READ_ADDR = "192.0.2.83";
/** Largest object the sink accepts (bytes). Above it the sink answers 413 and stores nothing. */
export const MIRROR_OBJECT_MAX = 2 * 1024 ** 3;
/** Largest response Workers Cache stores at launch (the Free plan limit, docs: Workers Cache limitations), bytes. */
export const CACHE_MAX = 512 * 1024 ** 2;
const HEAD_MAX = 8 * 1024;

/** The only files a mirror has: one regex for the sink and the server, so nothing else is ever written or read. */
const FILE = /^(HEAD|info\/refs|objects\/info\/packs|packed-refs|objects\/pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev|bitmap)|bundles\/[0-9a-f]{64}\.bundle|bundle-list|manifest\.json)$/;
const SEG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export interface MirrorPath { host: string; org: string; repo: string; file: string; key: string; immutable: boolean }

/** `<host>/<org>/<repo>.git/<file>` -> its R2 key and cache class, or null for anything outside the layout. */
export function mirrorPath(p: string): MirrorPath | null {
	const m = /^([a-z0-9.-]{1,100})\/([^/]+)\/([^/]+)\.git\/(.+)$/.exec(p);
	if (!m) return null;
	const [, host, org, repo, file] = m as unknown as [string, string, string, string, string];
	if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || !SEG.test(org) || !SEG.test(repo) || org.includes("..") || repo.includes("..") || !FILE.test(file)) return null;
	return { host, org, repo, file, key: `mirror/${host}/${org}/${repo}.git/${file}`, immutable: /^(objects\/pack\/|bundles\/)/.test(file) };
}

export function contentType(file: string): string {
	if (file.endsWith(".pack")) return "application/x-git-packed-objects";
	if (file.endsWith(".idx")) return "application/x-git-packed-objects-toc";
	if (file.endsWith(".bundle")) return "application/x-git-bundle";
	if (file.endsWith(".json")) return "application/json";
	return "text/plain; charset=utf-8";
}

/**
 * Immutable (content-addressed) files: a year. objects/info/packs: stale at once (max-age=0, must-revalidate), every
 * read reaches R2. Refs, HEAD, manifest: POINTER_TTL_S. Safe because a refresh only ever adds packs (prepare.sh never
 * deletes one) and publishes the packs list before the refs: a client reads info/refs first, then the packs list, so
 * whatever refs it sees (up to POINTER_TTL_S old) name objects in packs the fresher list has. Never the other way
 * round: a cached packs list with fresher refs could miss the new pack, which is why only the refs may be cached.
 */
export const POINTER_TTL_S = 30;
export const cacheControl = (immutable: boolean, file = "") =>
	immutable ? "public, max-age=31536000, immutable" : file === "objects/info/packs" ? "public, max-age=0, must-revalidate" : `public, max-age=${POINTER_TTL_S}`;

const notFound = () => new Response("not found\n", { status: 404, headers: { "cache-control": "no-store" } });

function headers(mp: MirrorPath, o: R2Object, cache: string): Headers {
	const h = new Headers({ "content-type": contentType(mp.file), "cache-control": cache, etag: o.httpEtag, "accept-ranges": "bytes", "x-mirror-filled-at": new Date().toISOString() });
	h.set("content-length", String(o.size));
	return h;
}

/**
 * Cached entrypoint: GET/HEAD /git/<host>/<org>/<repo>.git/<file> from GOLDEN. Returns full 200s only; Workers Cache
 * strips Range before calling us and slices the stored body itself. Objects over CACHE_MAX are served no-store (the
 * default entrypoint answers their Range requests from R2 directly, mirrorRange).
 */
export class GitMirror extends WorkerEntrypoint<{ GOLDEN?: R2Bucket; MIRROR?: string }> {
	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const mp = url.pathname.startsWith("/git/") ? mirrorPath(url.pathname.slice(5)) : null;
		// A mirror never has loose objects; a dumb client probes one per wanted tip before it reads the packs list.
		// Their 404 is a fact about the layout, so it is cached (a clone's probes then never reach R2 or this code).
		if (/^\/git\/.+\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(url.pathname)) return new Response("not found\n", { status: 404, headers: { "cache-control": "public, max-age=86400" } });
		if (this.env.MIRROR !== "1" || !this.env.GOLDEN || !mp || (req.method !== "GET" && req.method !== "HEAD")) return notFound();
		const o = req.method === "HEAD" ? await this.env.GOLDEN.head(mp.key) : await this.env.GOLDEN.get(mp.key);
		if (!o) return notFound();
		const h = headers(mp, o, o.size > CACHE_MAX ? "no-store" : cacheControl(mp.immutable, mp.file));
		return new Response(req.method === "HEAD" || !("body" in o) ? null : (o as R2ObjectBody).body, { headers: h });
	}
}

/** Default entrypoint, Range on an object above CACHE_MAX (not cacheable): 206 from R2. null: let the cached entrypoint answer. */
export async function mirrorRange(req: Request, bucket: R2Bucket): Promise<Response | null> {
	const range = req.headers.get("range");
	const mp = mirrorPath(new URL(req.url).pathname.slice(5));
	if (!range || !mp || !mp.immutable || req.method !== "GET") return null;
	const head = await bucket.head(mp.key);
	if (!head || head.size <= CACHE_MAX) return null;
	const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
	const start = m ? Number(m[1]) : NaN, end = m && m[2] ? Math.min(Number(m[2]), head.size - 1) : head.size - 1;
	if (!(start <= end)) return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}`, "cache-control": "no-store" } });
	const o = await bucket.get(mp.key, { range: { offset: start, length: end - start + 1 } });
	if (!o) return notFound();
	return new Response(o.body, { status: 206, headers: { "content-type": contentType(mp.file), "content-range": `bytes ${start}-${end}/${head.size}`, "content-length": String(end - start + 1), "cache-control": "no-store", etag: head.httpEtag } });
}

export interface MirrorSink { bucket: R2Bucket; token: string }
/** What a guest's network gets: the upload sink (needs MIRROR_TOKEN) and the read route, either may be off. */
export interface MirrorNet { sink: MirrorSink | null; read: Fetcher | null }
/** null unless MIRROR=1. The read route needs the GitMirror entrypoint (ctx.exports.GitMirror). */
export const mirrorNet = (env: MirrorSinkEnv, gm: Fetcher | null): MirrorNet | null =>
	env.MIRROR === "1" ? { sink: mirrorSink(env), read: gm } : null;

/** Most requests one read connection serves (a dumb clone needs a handful), then it closes. */
const READ_REQS_MAX = 1000;

/**
 * The guest's read route at MIRROR_READ_ADDR:80: HTTP/1.1 with keep-alive, one request at a time (pipelined requests
 * wait in `head`). GET/HEAD only, the path goes through mirrorPath (or the loose-object 404) in GitMirror itself, an
 * optional `range` header is passed on. The body streams from the entrypoint with backpressure (pause/resume).
 */
export function mirrorReadConn(ev: NetConnectionEvents, log: (m: string) => void, read: Fetcher, onEnd: () => void): NetConnection {
	let closed = false, busy = false, paused = false, wake: (() => void) | null = null, head = new Uint8Array(0), served = 0, ended = false;
	const enc = new TextEncoder();
	const finish = () => { if (closed) return; closed = true; wake?.(); onEnd(); ev.onClose(null); };
	const send = async (b: Uint8Array) => { while (paused && !closed) await new Promise<void>((r) => { wake = r; }); if (!closed) ev.onData(b); };
	const serve = async (lines: string[]): Promise<boolean> => {
		const [method = "", target = ""] = lines[0]!.split(" ");
		const hv = (n: string) => lines.slice(1).find((l) => l.toLowerCase().startsWith(n + ":"))?.slice(n.length + 1).trim() ?? "";
		const keep = !/close/i.test(hv("connection")) && ++served < READ_REQS_MAX;
		const conn = keep ? "keep-alive" : "close";
		if ((method !== "GET" && method !== "HEAD") || !target.startsWith("/git/")) {
			await send(enc.encode(`HTTP/1.1 405 ERR\r\ncontent-type: text/plain\r\ncontent-length: 25\r\nconnection: ${conn}\r\n\r\nmirror: GET /git/... only\n`));
			return keep;
		}
		const h = new Headers(); const range = hv("range"); if (range) h.set("range", range);
		const t0 = Date.now();
		const r = await read.fetch(new Request(`http://mirror${target.split("?")[0]}`, { method, headers: h }));
		const len = r.headers.get("content-length");
		let out = `HTTP/1.1 ${r.status} ${r.statusText || "OK"}\r\n`;
		for (const k of ["content-type", "content-range", "etag", "accept-ranges", "cf-cache-status", "x-mirror-filled-at"]) { const v = r.headers.get(k); if (v) out += `${k}: ${v}\r\n`; }
		// No content-length (should not happen: the entrypoint sets it): close-delimited body, and the connection ends.
		const delim = len !== null || method === "HEAD";
		await send(enc.encode(out + (len !== null ? `content-length: ${len}\r\n` : "") + `connection: ${delim && keep ? "keep-alive" : "close"}\r\n\r\n`));
		let n = 0;
		if (r.body && method === "GET") { const rd = r.body.getReader(); for (;;) { const { done, value } = await rd.read(); if (done || closed) break; n += value.length; await send(value); } if (closed) void rd.cancel().catch(() => {}); }
		else void r.body?.cancel();
		if (served <= 20 || r.status !== 404) log(`[mirror] read ${method} ${target.slice(0, 120)} -> ${r.status} ${r.headers.get("cf-cache-status") ?? "-"} ${n}B ${Date.now() - t0}ms`);
		return delim && keep;
	};
	const pump = async () => {
		if (busy) return; busy = true;
		try {
			for (;;) {
				if (closed) return;
				let he = -1;
				for (let i = 0; i + 3 < head.length; i++) if (head[i] === 13 && head[i + 1] === 10 && head[i + 2] === 13 && head[i + 3] === 10) { he = i; break; }
				if (he < 0) { if (head.length > HEAD_MAX) finish(); else if (ended) finish(); return; }
				const lines = new TextDecoder().decode(head.subarray(0, he)).split("\r\n"); head = head.slice(he + 4);
				if (!(await serve(lines))) return finish();
			}
		} catch (e) { log(`[mirror] read: ${e instanceof Error ? e.message : "error"}`); finish(); } finally { busy = false; }
	};
	queueMicrotask(() => ev.onConnect());
	return {
		write(data) { if (closed) return; const nb = new Uint8Array(head.length + data.length); nb.set(head); nb.set(data, head.length); head = nb; void pump(); },
		end() { ended = true; void pump(); },
		destroy() { if (!closed) { closed = true; wake?.(); onEnd(); } },
		pause() { paused = true; },
		resume() { paused = false; const w = wake; wake = null; w?.(); },
		get buffered() { return 0; },
	};
}
export interface MirrorSinkEnv { MIRROR?: string; MIRROR_TOKEN?: string; GOLDEN?: R2Bucket }
/** The sink is on only with MIRROR=1, a MIRROR_TOKEN secret of at least 16 bytes, and a GOLDEN bucket. */
export const mirrorSink = (env: MirrorSinkEnv): MirrorSink | null =>
	env.MIRROR === "1" && env.GOLDEN && (env.MIRROR_TOKEN ?? "").length >= 16 ? { bucket: env.GOLDEN, token: env.MIRROR_TOKEN! } : null;

function sameStr(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

/**
 * The guest's upload sink at MIRROR_SINK_ADDR:80: `PUT /<host>/<org>/<repo>.git/<file>` with content-length,
 * `x-mirror-token` and `x-sha256` (hex). The body streams into R2 (FixedLengthStream, never held whole) and R2 checks
 * the sha256, so a short or corrupted upload stores nothing. Answers 200 "<key> <size> <sha256>" or an error status.
 */
export function mirrorSinkConn(ev: NetConnectionEvents, log: (m: string) => void, sink: MirrorSink, onEnd: () => void): NetConnection {
	let closed = false, head = new Uint8Array(0), want = -1, got = 0, pending = 0, done = false;
	let writer: WritableStreamDefaultWriter<Uint8Array> | null = null, put: Promise<R2Object | null> | null = null;
	const enc = new TextEncoder();
	const finish = () => { if (closed) return; closed = true; onEnd(); ev.onClose(null); };
	const reply = (status: number, text: string) => {
		if (done) return; done = true;
		if (!closed) ev.onData(enc.encode(`HTTP/1.1 ${status} ${status === 200 ? "OK" : "ERR"}\r\ncontent-type: text/plain\r\ncontent-length: ${text.length + 1}\r\nconnection: close\r\n\r\n${text}\n`));
		void writer?.abort().catch(() => {});
		finish();
	};
	const feed = (b: Uint8Array) => {
		if (!writer || !b.length) return;
		const n = Math.min(b.length, want - got);
		got += n; pending += n;
		writer.write(b.slice(0, n)).then(() => { pending -= n; if (!closed) ev.onDrain(); }, () => {});
		if (got === want) {
			const w = writer; writer = null;
			void w.close().then(() => put).then((o) => reply(o ? 200 : 500, o ? `${o.key} ${o.size} ${o.checksums.sha256 ? [...new Uint8Array(o.checksums.sha256)].map((x) => x.toString(16).padStart(2, "0")).join("") : "-"}` : "put failed"),
				(e) => { log(`[mirror] put: ${e}`); reply(422, "sink: upload rejected (sha256 mismatch or short body)"); });
		}
	};
	const start = (lines: string[], rest: Uint8Array) => {
		const [method = "", target = ""] = lines[0]!.split(" ");
		const hv = (n: string) => lines.slice(1).find((l) => l.toLowerCase().startsWith(n + ":"))?.slice(n.length + 1).trim() ?? "";
		const mp = mirrorPath(target.replace(/^\//, ""));
		const sha = hv("x-sha256").toLowerCase(), len = Number(hv("content-length") || NaN);
		if (method !== "PUT") return reply(405, "sink: PUT only");
		if (!sameStr(hv("x-mirror-token"), sink.token)) return reply(401, "sink: bad token");
		if (!mp) return reply(400, "sink: path outside the mirror layout");
		if (!/^[0-9a-f]{64}$/.test(sha)) return reply(400, "sink: x-sha256 (hex) required");
		if (!Number.isInteger(len) || len < 1 || len > MIRROR_OBJECT_MAX) return reply(413, `sink: content-length 1..${MIRROR_OBJECT_MAX}`);
		want = len;
		const fls = new FixedLengthStream(len);
		writer = fls.writable.getWriter();
		put = sink.bucket.put(mp.key, fls.readable, { sha256: sha, httpMetadata: { contentType: contentType(mp.file) } });
		put.catch(() => {});
		log(`[mirror] PUT ${mp.key} ${len} B`);
		feed(rest);
	};
	queueMicrotask(() => ev.onConnect());
	return {
		write(data) {
			if (closed || done) return;
			if (want >= 0) return feed(data);
			const nb = new Uint8Array(head.length + data.length); nb.set(head); nb.set(data, head.length); head = nb;
			let he = -1;
			for (let i = 0; i + 3 < head.length; i++) if (head[i] === 13 && head[i + 1] === 10 && head[i + 2] === 13 && head[i + 3] === 10) { he = i; break; }
			if (he < 0) { if (head.length > HEAD_MAX) reply(431, "sink: head too large"); return; }
			start(new TextDecoder().decode(head.subarray(0, he)).split("\r\n"), head.subarray(he + 4));
		},
		end() { if (!done) reply(400, "sink: incomplete request"); },
		destroy() { if (!closed) { closed = true; done = true; void writer?.abort().catch(() => {}); onEnd(); } },
		pause() {},
		resume() {},
		// Bytes handed to R2 but not yet taken: the guest's TCP window closes while R2 is behind.
		get buffered() { return pending; },
	};
}
