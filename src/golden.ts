// SPDX-License-Identifier: MIT
// CI golden disks (src/ci.ts): a VM's data disk copied to R2 once, then read by many CI shards, so
// each starts with the toolchain and checkout instead of installing them. Layout under
// `golden/<name>/` in the bucket:
//   <export>/c<i>            gzip([u32 count][count x (u32 block, u32 len)][data...]): the blocks,
//                            2048 per object (the format every version reads; importGolden)
//   <export>/k<kib>/<c>      chunk c of the disk, kib KiB, raw, trailing zero blocks cut off;
//                            only chunks with data (store.ts lazy golden overlay)
//   <export>/k<kib>/index.json  that layout's chunk list and logical digest, written last
//   manifest.json            written last; names <export> (a golden without one is incomplete)
// Goldens are immutable: an export never overwrites a manifest unless asked to (replace), and every
// export has its own prefix, so a run reading one never sees it change. A chunk layout is derived
// from an export's c<i> objects (rechunkGolden) and written once under that export's prefix.

/** Rows (4 KiB blocks) per R2 object, about 8 MiB before compression. */
const CHUNK = 2048;
/** Rows per storage transaction when importing (each followed by storage.sync()). */
const IMPORT_TX = 512;
/** Chunk objects written at once. */
const PUT_PAR = 16;

/** R2 answers a busy moment with 503 (10043), 500 (10001) or 429 (10058); the docs say retry with backoff. */
export async function r2put(bucket: R2Bucket, key: string, body: string | Uint8Array, opts?: R2PutOptions): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try { await bucket.put(key, body, opts); return; } catch (e) {
			const msg = String((e as Error)?.message ?? e);
			if (attempt >= 5 || !/\((10001|10043|10058)\)\s*$/.test(msg)) throw e;
			await new Promise((r) => setTimeout(r, 250 * 2 ** attempt + Math.random() * 250));
		}
	}
}

import { BLOCK, CHUNK_KIBS, DiskHasher, chunkKey, diskBlocks, startPool, stopPool, type ChunkIndex, type GoldenSource } from "./store.ts";
import { imageKey, imageRoot, indexKey, rangePointerKey, sha256Hex, type RangeIndex } from "./range.ts";

/**
 * What a pooled disk is pooled on: the golden's name and the export it came from (its chunk
 * prefix when the manifest names one, else the export time), so a golden replaced under the same
 * name never matches a pool seeded from the old one.
 */
export function goldenVersion(m: GoldenManifest & { prefix?: string }): string { return `${m.name}@${m.prefix ?? m.at}`; }

/** The manifest of golden `name`, or undefined. */
export async function goldenManifest(bucket: R2Bucket, name: string): Promise<GoldenManifest | undefined> {
	const o = await bucket.get(`golden/${name}/manifest.json`);
	return o ? await o.json<GoldenManifest>() : undefined;
}

export interface GoldenManifest { name: string; identity: string; gen: string | null; rows: number; bytes: number; packed: number; chunks: number; at: string; ms: number;
	/** Where the chunks are (`golden/<name>/<export>/`), so a replacement is atomic: the old manifest keeps naming the old chunks until the new one is written. Absent: `golden/<name>/`. */
	prefix?: string;
	/** Chunk layouts written with the export (KiB); others are made by rechunkGolden. */
	layouts?: number[];
	/** Logical digest (store.ts DiskHasher) of the exported disk. */
	sha256?: string }

/** Where golden `name`'s objects are: its export prefix. */
export function goldenPrefix(m: GoldenManifest): string {
	const pre = `golden/${m.name}/`;
	return typeof m.prefix === "string" && m.prefix.startsWith(pre) ? m.prefix : pre;
}

async function gz(data: Uint8Array, mode: "gzip" | "gunzip"): Promise<Uint8Array> {
	const s = new Blob([data]).stream().pipeThrough(mode === "gzip" ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Write chunk objects with at most PUT_PAR in flight. */
class ChunkWriter {
	#inflight = new Set<Promise<void>>();
	chunks: number[] = [];
	bytes = 0;
	constructor(readonly bucket: R2Bucket, readonly prefix: string, readonly kib: number) {}
	async put(c: number, data: Uint8Array): Promise<void> {
		let len = data.length;
		while (len >= BLOCK && isZeroRange(data, len - BLOCK, len)) len -= BLOCK;
		if (!len) return;
		this.chunks.push(c);
		this.bytes += len;
		const p = r2put(this.bucket, chunkKey(this.prefix, this.kib, c), data.slice(0, len)).then(() => { this.#inflight.delete(p); });
		this.#inflight.add(p);
		if (this.#inflight.size >= PUT_PAR) await Promise.race(this.#inflight);
	}
	async done(sha256: string, blocks: number): Promise<ChunkIndex> {
		await Promise.all(this.#inflight);
		const ix: ChunkIndex = { kib: this.kib, chunks: this.chunks, blocks, sha256, bytes: this.bytes, at: new Date().toISOString() };
		await r2put(this.bucket, `${this.prefix}k${this.kib}/index.json`, JSON.stringify(ix));
		return ix;
	}
}

function isZeroRange(b: Uint8Array, s: number, e: number): boolean {
	const w = new Uint32Array(b.buffer, b.byteOffset + s, (e - s) >> 2);
	for (let i = 0; i < w.length; i++) if (w[i]) return false;
	return true;
}

/** Collects ascending blocks into chunks of `kib` and hands each finished chunk to a writer. */
class Rechunker {
	#c = -1;
	#buf: Uint8Array;
	readonly bpc: number;
	constructor(readonly w: ChunkWriter) { this.#buf = new Uint8Array(w.kib * 1024); this.bpc = (w.kib * 1024) / BLOCK; }
	async add(n: number, d: Uint8Array): Promise<void> {
		const c = Math.floor(n / this.bpc);
		if (c !== this.#c) { await this.flush(); this.#c = c; }
		this.#buf.set(d.subarray(0, BLOCK), (n - c * this.bpc) * BLOCK);
	}
	async flush(): Promise<void> {
		if (this.#c < 0) return;
		await this.w.put(this.#c, this.#buf);
		this.#buf = new Uint8Array(this.w.kib * 1024);
		this.#c = -1;
	}
}

/**
 * Copy this object's data disk (every layer: chunk rows, legacy rows, a lazy golden) to R2 as golden
 * `name`: the c<i> objects every version reads, plus the chunk layout of this disk's chunk size.
 */
export async function exportGolden(storage: DurableObjectStorage, bucket: R2Bucket, name: string, replace = false, src: GoldenSource | null = null, kibs: number[] = []): Promise<GoldenManifest> {
	const t0 = Date.now(), sql = storage.sql;
	// Goldens are immutable unless the caller says otherwise: a run reading one must not see it change under it.
	if (!replace && await bucket.head(`golden/${name}/manifest.json`)) throw new Error(`golden ${name} exists (pass replace: true to replace it)`);
	const pre = `golden/${name}/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}/`;
	const meta = new Map(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k as string, r.v as string]));
	if (!meta.get("identity")) throw new Error("this object has no data disk");
	const layouts = [...new Set([Number(meta.get("chunk_kib") ?? 64), ...kibs])].filter((k) => (CHUNK_KIBS as readonly number[]).includes(k));
	const rechunk = layouts.map((k) => new Rechunker(new ChunkWriter(bucket, pre, k)));
	const hash = new DiskHasher();
	let chunks = 0, rows = 0, bytes = 0, packed = 0;
	let part: Array<[number, Uint8Array]> = [];
	const putPart = async () => {
		if (!part.length) return;
		const size = 4 + part.length * 8 + part.length * BLOCK;
		const buf = new Uint8Array(size), dv = new DataView(buf.buffer);
		dv.setUint32(0, part.length, true);
		let off = 4 + part.length * 8;
		part.forEach(([n, d], i) => { dv.setUint32(4 + i * 8, n, true); dv.setUint32(8 + i * 8, BLOCK, true); buf.set(d, off); off += BLOCK; });
		const z = await gz(buf, "gzip");
		await r2put(bucket, `${pre}c${chunks}`, z);
		chunks++; rows += part.length; bytes += size; packed += z.length;
		part = [];
	};
	for await (const batch of diskBlocks(storage, src)) {
		for (const [n, d] of batch) {
			const copy = d.slice();
			part.push([n, copy]);
			await hash.add(n, copy);
			for (const r of rechunk) await r.add(n, copy);
			if (part.length >= CHUNK) await putPart();
		}
	}
	await putPart();
	const sha256 = await hash.hex();
	for (const r of rechunk) { await r.flush(); await r.w.done(sha256, hash.blocks); }
	const m: GoldenManifest = { name, identity: meta.get("identity")!, gen: meta.get("gen") ?? null, rows, bytes, packed, chunks, at: new Date().toISOString(), ms: 0, prefix: pre, layouts, sha256 };
	m.ms = Date.now() - t0;
	await r2put(bucket, `golden/${name}/manifest.json`, JSON.stringify(m));
	return m;
}

/** Each block of golden `name`'s c<i> objects, in order (the export's own format: independent of the chunk layouts). */
async function eachLegacyBlock(bucket: R2Bucket, m: GoldenManifest, f: (n: number, d: Uint8Array) => Promise<void>): Promise<number> {
	const base = goldenPrefix(m);
	const fetchPart = async (i: number): Promise<Uint8Array> => {
		const o = await bucket.get(`${base}c${i}`);
		if (!o) throw new Error(`golden ${m.name}: object c${i} missing`);
		return gz(new Uint8Array(await o.arrayBuffer()), "gunzip");
	};
	let next = m.chunks > 0 ? fetchPart(0) : undefined, rows = 0, last = -1;
	for (let i = 0; i < m.chunks; i++) {
		const buf = await next!;
		next = i + 1 < m.chunks ? fetchPart(i + 1) : undefined;
		const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), count = dv.getUint32(0, true);
		let off = 4 + count * 8;
		for (let k = 0; k < count; k++) {
			const n = dv.getUint32(4 + k * 8, true), len = dv.getUint32(8 + k * 8, true);
			if (n <= last) throw new Error(`golden ${m.name}: blocks out of order at ${n}`);
			last = n;
			const d = new Uint8Array(BLOCK);
			d.set(buf.subarray(off, off + Math.min(len, BLOCK)));
			await f(n, d);
			off += len;
		}
		rows += count;
	}
	if (rows !== m.rows) throw new Error(`golden ${m.name}: ${rows} rows, manifest says ${m.rows}`);
	return rows;
}

/**
 * Make the `kib` chunk layout of golden `name` from its c<i> objects (once: an existing layout is
 * returned as it is; the export is immutable, so the layout is too). Also gives the golden's logical
 * digest, computed from the c<i> objects, not from the layout.
 */
export async function rechunkGolden(bucket: R2Bucket, name: string, kib: number): Promise<ChunkIndex & { made: boolean; ms: number }> {
	const t0 = Date.now();
	if (!(CHUNK_KIBS as readonly number[]).includes(kib)) throw new Error(`chunk size ${kib}: not one of ${CHUNK_KIBS.join(", ")}`);
	const m = await goldenManifest(bucket, name);
	if (!m) throw new Error(`no golden ${name}`);
	const pre = goldenPrefix(m);
	const have = await bucket.get(`${pre}k${kib}/index.json`);
	if (have) return { ...(await have.json<ChunkIndex>()), made: false, ms: Date.now() - t0 };
	const w = new ChunkWriter(bucket, pre, kib), r = new Rechunker(w), hash = new DiskHasher();
	await eachLegacyBlock(bucket, m, async (n, d) => { await hash.add(n, d); await r.add(n, d); });
	await r.flush();
	const ix = await w.done(await hash.hex(), hash.blocks);
	return { ...ix, made: true, ms: Date.now() - t0 };
}

/** The logical digest of golden `name` from its c<i> objects (the reset proof's reference). */
export async function goldenDigest(bucket: R2Bucket, name: string): Promise<{ sha256: string; blocks: number; rows: number; ms: number }> {
	const t0 = Date.now();
	const m = await goldenManifest(bucket, name);
	if (!m) throw new Error(`no golden ${name}`);
	const hash = new DiskHasher();
	const rows = await eachLegacyBlock(bucket, m, (n, d) => hash.add(n, d));
	return { sha256: await hash.hex(), blocks: hash.blocks, rows, ms: Date.now() - t0 };
}

/**
 * Replace this object's data disk with golden `name` from R2, as 4 KiB rows (the old, non-lazy way:
 * ~64k+ rows written per import; diskPrepare now makes a lazy shard instead). The identity is
 * written last, so an import cut short leaves a disk that the next open() clears (identity
 * mismatch) instead of a half copy.
 */
export async function importGolden(storage: DurableObjectStorage, bucket: R2Bucket, name: string): Promise<GoldenManifest & { importMs: number; fetchMs: number }> {
	const t0 = Date.now(), sql = storage.sql;
	const m = await goldenManifest(bucket, name);
	if (!m) throw new Error(`no golden ${name}`);
	sql.exec("CREATE TABLE IF NOT EXISTS blk (n INTEGER PRIMARY KEY, d BLOB NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS blk_pool (n INTEGER PRIMARY KEY, d BLOB)");
	stopPool(storage);
	storage.transactionSync(() => {
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", `importing:${name}`);
		sql.exec("DELETE FROM meta WHERE k IN ('gen', 'golden', 'lazy')");
	});
	// Old rows go in batches (one DELETE of every row is one huge transaction); so does a
	// job's undo journal (store.ts), which describes the old disk, not this one.
	for (const [t, k] of [["blk", "n"], ["blk_undo", "n"], ["blk_pool", "n"], ["chk", "c"], ["chk_undo", "c"]] as const) {
		if (!sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length) continue;
		for (;;) {
			if (!sql.exec(`SELECT ${k} FROM ${t} LIMIT 1`).toArray().length) break;
			sql.exec(`DELETE FROM ${t} WHERE ${k} IN (SELECT ${k} FROM ${t} LIMIT 4096)`);
			await storage.sync();
		}
	}
	const fetchMs = 0;
	let batch: Array<[number, Uint8Array]> = [];
	const flush = async () => {
		const part = batch;
		batch = [];
		storage.transactionSync(() => { for (const [n, d] of part) sql.exec("INSERT OR REPLACE INTO blk (n, d) VALUES (?, ?)", n, d); });
		await storage.sync();
	};
	await eachLegacyBlock(bucket, m, async (n, d) => { batch.push([n, d]); if (batch.length >= IMPORT_TX) await flush(); });
	await flush();
	storage.transactionSync(() => {
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", m.identity);
		if (m.gen !== null) sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('gen', ?)", m.gen);
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('golden', ?)", name);
	});
	await storage.sync();
	// From now on every first change to a block keeps its golden row (store.ts pool journal), so the
	// next job on this disk can start from the golden again by rewriting only what was dirtied.
	startPool(storage, goldenVersion(m), m.gen);
	await storage.sync();
	return { ...m, importMs: Date.now() - t0, fetchMs };
}

/** Image object bytes per multipart part (R2: every part but the last the same size, at least 5 MiB). */
const RANGE_PART = 8 << 20;

/** Each non-empty `kib` chunk of golden `name` in ascending order (from its c<i> objects), full size. */
async function eachChunk(bucket: R2Bucket, m: GoldenManifest, kib: number, f: (c: number, d: Uint8Array) => Promise<void>): Promise<void> {
	const bpc = (kib * 1024) / BLOCK;
	let cur = -1, buf = new Uint8Array(kib * 1024), any = false;
	const flush = async () => { if (cur >= 0 && any) await f(cur, buf); buf = new Uint8Array(kib * 1024); any = false; };
	await eachLegacyBlock(bucket, m, async (n, d) => {
		const c = Math.floor(n / bpc);
		if (c !== cur) { await flush(); cur = c; }
		if (!isZeroRange(d, 0, BLOCK)) { buf.set(d.subarray(0, BLOCK), (n - c * bpc) * BLOCK); any = true; }
	});
	await flush();
}

/**
 * The range image of golden `name` at `kib` (range.ts): made once from the c<i> objects (two passes: sums and
 * content address first, then the upload, so the object's key is its content address), then found by its pointer.
 */
export async function rangeGolden(bucket: R2Bucket, name: string, kib: number): Promise<{ index: string; image: string; chunks: number; size: number; made: boolean; ms: number }> {
	const t0 = Date.now();
	if (!(CHUNK_KIBS as readonly number[]).includes(kib)) throw new Error(`chunk size ${kib}: not one of ${CHUNK_KIBS.join(", ")}`);
	const m = await goldenManifest(bucket, name);
	if (!m) throw new Error(`no golden ${name}`);
	const ptr = rangePointerKey(goldenPrefix(m), kib);
	const have = await bucket.get(ptr);
	if (have) {
		const p = await have.json<{ index: string; image: string; chunks: number; size: number }>();
		return { ...p, made: false, ms: Date.now() - t0 };
	}
	const chunks: number[] = [], sums: string[] = [], hash = new DiskHasher();
	await eachLegacyBlock(bucket, m, (n, d) => hash.add(n, d));
	await eachChunk(bucket, m, kib, async (c, d) => { chunks.push(c); sums.push(await sha256Hex(d)); });
	const image = await imageRoot(kib, sums), size = chunks.length * kib * 1024;
	if (!await bucket.head(imageKey(image))) {
		const up = await bucket.createMultipartUpload(imageKey(image), { httpMetadata: { contentType: "application/octet-stream" } });
		const parts: R2UploadedPart[] = [];
		let part = new Uint8Array(RANGE_PART), off = 0, i = 0;
		const put = async (b: Uint8Array) => { parts.push(await up.uploadPart(parts.length + 1, b)); };
		await eachChunk(bucket, m, kib, async (c, d) => {
			if (c !== chunks[i]) throw new Error(`golden ${name}: chunk ${c} at position ${i}, first pass had ${chunks[i]}`);
			if (await sha256Hex(d) !== sums[i]) throw new Error(`golden ${name}: chunk ${c} changed between passes`);
			i++;
			part.set(d, off); off += d.length;
			if (off === RANGE_PART) { await put(part); part = new Uint8Array(RANGE_PART); off = 0; }
		});
		if (off) await put(part.slice(0, off));
		await up.complete(parts);
	}
	const ix: RangeIndex = { format: 1, kib, image, size, chunks, sums, sha256: await hash.hex(), blocks: hash.blocks, at: new Date().toISOString() };
	const bytes = new TextEncoder().encode(JSON.stringify(ix)), index = await sha256Hex(bytes);
	await bucket.put(indexKey(index), bytes, { httpMetadata: { contentType: "application/json" } });
	await bucket.put(ptr, JSON.stringify({ index, image, chunks: chunks.length, size }));
	return { index, image, chunks: chunks.length, size, made: true, ms: Date.now() - t0 };
}
