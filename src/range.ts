// SPDX-License-Identifier: MIT
// Range-addressable golden images (read through Workers Cache).
//
// A golden disk's used chunks (kib KiB each, the lazy overlay's chunk c) as ONE raw object in R2,
// compact: only chunks with data, in ascending chunk order, each padded to the full chunk size, so
// position p is bytes [p * kib KiB, (p + 1) * kib KiB). Next to it, a small index (JSON):
//   img/sha256/<root>        the image object; root = sha256 over (kib as u32 LE, then each chunk's sha256 in order)
//   img/index/<indexSha>     RangeIndex JSON; indexSha = sha256 of its exact bytes
//   <export prefix>r<kib>.json  { index: <indexSha> }: which index belongs to a golden export (derived, written once)
// Both objects are content-addressed and immutable. A lazy disk reading one records `rimg/<indexSha>/` as its
// golden prefix (store.ts LazyGolden.prefix): the index hash is pinned in the disk's own rows; the index pins every
// chunk's sha256, and every fetched chunk is checked against it before the guest sees it.
//
// Reads go through the ImageRange entrypoint (index.ts) via ctx.exports, whose fetch() responses are cached by
// Workers Cache (per-entrypoint cache config; Cache-Control immutable). No Cache API is used anywhere.

import type { ChunkIndex, GoldenSource } from "./store.ts";
import { memSource } from "./memacct.ts";

export const RANGE_PREFIX = "rimg/";
const HEX64 = /^[0-9a-f]{64}$/;

export interface RangeIndex {
	format: 1;
	kib: number;
	/** Image object root (img/sha256/<image>). */
	image: string;
	/** Image object bytes (chunks.length * kib KiB). */
	size: number;
	/** Guest chunk numbers, ascending; position i is chunk chunks[i]. */
	chunks: number[];
	/** sha256 (hex) of each stored chunk, by position. */
	sums: string[];
	/** Logical digest of the disk (store.ts DiskHasher) and its non-zero 4 KiB blocks. */
	sha256: string;
	blocks: number;
	at: string;
}

export const imageKey = (root: string): string => `img/sha256/${root}`;
export const indexKey = (sha: string): string => `img/index/${sha}`;
export const rangePointerKey = (prefix: string, kib: number): string => `${prefix}r${kib}.json`;

export async function sha256Hex(d: Uint8Array | ArrayBuffer): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", d))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The image root over per-chunk sums (content address of the image bytes, computable before the upload). */
export async function imageRoot(kib: number, sums: string[]): Promise<string> {
	const buf = new Uint8Array(4 + sums.length * 32), dv = new DataView(buf.buffer);
	dv.setUint32(0, kib, true);
	sums.forEach((s, i) => { for (let k = 0; k < 32; k++) buf[4 + i * 32 + k] = parseInt(s.slice(k * 2, k * 2 + 2), 16); });
	return sha256Hex(buf);
}

// ---------------------------------------------------------------------------
// The ImageRange entrypoint's handler (strict path; reads only content-addressed image objects).

type ImgPath = { kind: "block"; root: string; log2: number; index: number } | { kind: "index"; sha: string } | { kind: "bad" };

export function parseImgPath(path: string): ImgPath {
	const b = /^\/img\/([0-9a-f]{64})\/(1[2-9]|20)\/(0|[1-9][0-9]{0,8})$/.exec(path);
	if (b) return { kind: "block", root: b[1]!, log2: Number(b[2]), index: Number(b[3]) };
	const x = /^\/idx\/([0-9a-f]{64})$/.exec(path);
	return x ? { kind: "index", sha: x[1]! } : { kind: "bad" };
}

const IMMUTABLE = "public, max-age=31536000, immutable";
const noStore = (status: number, msg: string): Response => new Response(msg + "\n", { status, headers: { "cache-control": "no-store" } });

/** GET /img/<root>/<log2>/<index> (one R2 range read: exactly that block) or /idx/<sha> (an index object). */
export async function serveImageRange(req: Request, bucket: R2Bucket | undefined): Promise<Response> {
	if (req.method !== "GET") return noStore(405, "GET only");
	if (!bucket) return noStore(503, "no GOLDEN bucket bound");
	const p = parseImgPath(new URL(req.url).pathname);
	switch (p.kind) {
		case "bad": return noStore(404, "not an image path");
		case "index": {
			const o = await bucket.get(indexKey(p.sha));
			if (!o) return noStore(404, "no such index");
			return new Response(o.body, { headers: { "cache-control": IMMUTABLE, "content-type": "application/json", etag: `"${p.sha}"` } });
		}
		case "block": {
			const size = 1 << p.log2, offset = p.index * size;
			const o = await bucket.get(imageKey(p.root), { range: { offset, length: size } });
			if (!o || offset >= o.size) return noStore(404, "no such block");
			return new Response(o.body, { headers: { "cache-control": IMMUTABLE, "content-type": "application/octet-stream", etag: `"${p.root}-${p.log2}-${p.index}"` } });
		}
		default: { const n: never = p; return n; }
	}
}

// ---------------------------------------------------------------------------
// The VM side: a GoldenSource over ImageRange.

/** Counters per isolate: ImageRange fetches (each one subrequest of the invocation that awaits it), bytes, verify ms. */
/** live: response bytes in hand (a block or a pack buffer and its chunk copies) until the call returns (memacct.ts). */
export const rangeStats = { fetches: 0, bytes: 0, ms: 0, verifyMs: 0, bad: 0, index: 0, live: 0 };
memSource("range", () => rangeStats.live);

export interface RangeOpts {
	/** Fetches in flight per chunks() call. */
	par: number;
	/** Chunks after a read to fetch into the isolate cache without waiting (0: none). */
	readahead: number;
	/** Check each chunk's sha256 against the index (the index hash is always checked). */
	verify: boolean;
}

export const RANGE_DEFAULTS: RangeOpts = { par: 16, readahead: 8, verify: true };

/** A source reading `rimg/<indexSha>/` prefixes through `img` (ctx.exports.ImageRange), others through `other`. */
export function rangeGoldenSource(img: Fetcher, other: GoldenSource | null, opts: RangeOpts): GoldenSource {
	const idx = new Map<string, Promise<{ ix: RangeIndex; pos: Map<number, number> }>>();
	const get = (path: string): Promise<Response> => { rangeStats.fetches++; return img.fetch(`https://img${path}`); };
	const load = (prefix: string): Promise<{ ix: RangeIndex; pos: Map<number, number> }> => {
		let p = idx.get(prefix);
		if (p) return p;
		p = (async () => {
			const sha = prefix.slice(RANGE_PREFIX.length, RANGE_PREFIX.length + 64);
			if (!HEX64.test(sha) || prefix !== `${RANGE_PREFIX}${sha}/`) throw new Error(`range image prefix ${prefix}: not rimg/<sha256>/`);
			const r = await get(`/idx/${sha}`);
			if (r.status !== 200) throw new Error(`range index ${sha}: HTTP ${r.status}`);
			const bytes = new Uint8Array(await r.arrayBuffer());
			rangeStats.index++;
			const got = await sha256Hex(bytes);
			if (got !== sha) { rangeStats.bad++; throw new Error(`range index ${sha}: refused, its bytes hash to ${got}`); }
			const ix = JSON.parse(new TextDecoder().decode(bytes)) as RangeIndex;
			if (ix.format !== 1 || ix.chunks.length !== ix.sums.length || await imageRoot(ix.kib, ix.sums) !== ix.image) throw new Error(`range index ${sha}: refused, inconsistent`);
			return { ix, pos: new Map(ix.chunks.map((c, i) => [c, i])) };
		})();
		idx.set(prefix, p);
		p.catch(() => { idx.delete(prefix); });
		return p;
	};
	const block = async (ix: RangeIndex, i: number): Promise<Uint8Array> => {
		const t = Date.now(), log2 = Math.log2(ix.kib * 1024);
		const r = await get(`/img/${ix.image}/${log2}/${i}`);
		if (r.status !== 200) throw new Error(`range image ${ix.image} block ${i}: HTTP ${r.status}`);
		const d = new Uint8Array(await r.arrayBuffer());
		rangeStats.ms += Date.now() - t; rangeStats.bytes += d.length;
		rangeStats.live += d.length;
		try { return await checked(ix, i, d); } finally { rangeStats.live -= d.length; }
	};
	const checked = async (ix: RangeIndex, i: number, d: Uint8Array): Promise<Uint8Array> => {
		if (d.length !== ix.kib * 1024) throw new Error(`range image ${ix.image} block ${i}: ${d.length} bytes, want ${ix.kib * 1024}`);
		if (opts.verify) {
			const tv = Date.now(), s = await sha256Hex(d);
			rangeStats.verifyMs += Date.now() - tv;
			if (s !== ix.sums[i]) { rangeStats.bad++; throw new Error(`range image ${ix.image} block ${i}: refused, sha256 ${s} is not the index's ${ix.sums[i]}`); }
		}
		return d;
	};
	return {
		kind: "range",
		readahead: opts.readahead,
		// A pack block (prefetch.ts): chunks cs back to back; each slice must hash to the index's sum for that chunk.
		async pack(prefix, root, log2, i, cs) {
			const { ix, pos } = await load(prefix);
			if (!HEX64.test(root)) throw new Error(`pack ${root}: not a sha256`);
			const t = Date.now(), r = await get(`/img/${root}/${log2}/${i}`);
			if (r.status !== 200) throw new Error(`pack ${root} block ${i}: HTTP ${r.status}`);
			const d = new Uint8Array(await r.arrayBuffer()), size = ix.kib * 1024, held = d.length + cs.length * size;
			rangeStats.ms += Date.now() - t; rangeStats.bytes += d.length;
			if (d.length < cs.length * size) throw new Error(`pack ${root} block ${i}: ${d.length} bytes, want ${cs.length * size}`);
			rangeStats.live += held;
			return Promise.all(cs.map(async (c, j) => {
				const p = pos.get(c), s = d.slice(j * size, (j + 1) * size);
				if (p === undefined || await sha256Hex(s) !== ix.sums[p]) { rangeStats.bad++; throw new Error(`pack ${root} block ${i}: chunk ${c} refused (not the index's bytes)`); }
				return s;
			})).finally(() => { rangeStats.live -= held; });
		},
		async index(prefix, kib) {
			if (!prefix.startsWith(RANGE_PREFIX)) return other ? other.index(prefix, kib) : null;
			const { ix } = await load(prefix);
			if (ix.kib !== kib) return null;
			const out: ChunkIndex = { kib: ix.kib, chunks: ix.chunks, blocks: ix.blocks, sha256: ix.sha256, bytes: ix.size, at: ix.at };
			return out;
		},
		async chunks(prefix, kib, cs) {
			if (!prefix.startsWith(RANGE_PREFIX)) {
				if (!other) throw new Error("no golden source for chunk-format goldens");
				return other.chunks(prefix, kib, cs);
			}
			const { ix, pos } = await load(prefix);
			const out: Uint8Array[] = cs.map(() => new Uint8Array(0)); // every slot is filled below, in place
			let next = 0;
			const worker = async (): Promise<void> => {
				for (let i = next++; i < cs.length; i = next++) {
					const p = pos.get(cs[i]!);
					if (p === undefined) throw new Error(`range image ${ix.image}: chunk ${cs[i]} is not in the index`);
					out[i] = await block(ix, p);
				}
			};
			await Promise.all(Array.from({ length: Math.min(opts.par, cs.length) }, worker));
			return out;
		},
	};
}
