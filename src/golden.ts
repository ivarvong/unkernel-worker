// SPDX-License-Identifier: MIT
// CI golden disks (src/ci.ts): a VM's data disk (store.ts rows) copied to R2 once, then into
// many VM objects, so each CI shard starts with the toolchain and checkout instead of
// installing them. Layout under `golden/<name>/` in the bucket: `c<i>` objects, each
// gzip([u32 count][count x (u32 block, u32 len)][data...]), then `manifest.json`, written
// last (a golden without one is incomplete).

/** Rows (4 KiB blocks) per R2 object, about 8 MiB before compression. */
const CHUNK = 2048;
/** Rows per storage transaction when importing (each followed by storage.sync()). */
const IMPORT_TX = 512;

import { startPool, stopPool } from "./store.ts";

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
	prefix?: string }

async function gz(data: Uint8Array, mode: "gzip" | "gunzip"): Promise<Uint8Array> {
	const s = new Blob([data]).stream().pipeThrough(mode === "gzip" ? new CompressionStream("gzip") : new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Copy this object's data disk (blk rows and its identity/gen) to R2 as golden `name`. */
export async function exportGolden(storage: DurableObjectStorage, bucket: R2Bucket, name: string, replace = false): Promise<GoldenManifest> {
	const t0 = Date.now(), sql = storage.sql;
	// Goldens are immutable unless the caller says otherwise: a run reading one must not see it change under it.
	if (!replace && await bucket.head(`golden/${name}/manifest.json`)) throw new Error(`golden ${name} exists (pass replace: true to replace it)`);
	const pre = `golden/${name}/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}/`;
	const meta = new Map(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k as string, r.v as string]));
	if (!meta.get("identity")) throw new Error("this object has no data disk");
	let last = -1, chunks = 0, rows = 0, bytes = 0, packed = 0;
	for (;;) {
		const part = sql.exec("SELECT n, d FROM blk WHERE n > ? ORDER BY n LIMIT ?", last, CHUNK).toArray();
		if (!part.length) break;
		const datas = part.map((r) => new Uint8Array(r.d as ArrayBuffer));
		const size = 4 + part.length * 8 + datas.reduce((s, d) => s + d.length, 0);
		const buf = new Uint8Array(size), dv = new DataView(buf.buffer);
		dv.setUint32(0, part.length, true);
		let off = 4 + part.length * 8;
		part.forEach((r, i) => { dv.setUint32(4 + i * 8, r.n as number, true); dv.setUint32(8 + i * 8, datas[i]!.length, true); buf.set(datas[i]!, off); off += datas[i]!.length; });
		const z = await gz(buf, "gzip");
		await bucket.put(`${pre}c${chunks}`, z);
		chunks++; rows += part.length; bytes += size; packed += z.length;
		last = part[part.length - 1]!.n as number;
	}
	const m: GoldenManifest = { name, identity: meta.get("identity")!, gen: meta.get("gen") ?? null, rows, bytes, packed, chunks, at: new Date().toISOString(), ms: 0, prefix: pre };
	m.ms = Date.now() - t0;
	await bucket.put(`golden/${name}/manifest.json`, JSON.stringify(m));
	return m;
}

/**
 * Replace this object's data disk with golden `name` from R2. The identity is written last,
 * so an import cut short leaves a disk that the next open() clears (identity mismatch)
 * instead of a half copy.
 */
export async function importGolden(storage: DurableObjectStorage, bucket: R2Bucket, name: string): Promise<GoldenManifest & { importMs: number; fetchMs: number }> {
	const t0 = Date.now(), sql = storage.sql, pre = `golden/${name}/`;
	const mo = await bucket.get(`${pre}manifest.json`);
	if (!mo) throw new Error(`no golden ${name}`);
	const m = await mo.json<GoldenManifest>();
	const base = typeof m.prefix === "string" && m.prefix.startsWith(pre) ? m.prefix : pre;
	sql.exec("CREATE TABLE IF NOT EXISTS blk (n INTEGER PRIMARY KEY, d BLOB NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
	sql.exec("CREATE TABLE IF NOT EXISTS blk_pool (n INTEGER PRIMARY KEY, d BLOB)");
	stopPool(storage);
	storage.transactionSync(() => {
		sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('identity', ?)", `importing:${name}`);
		sql.exec("DELETE FROM meta WHERE k IN ('gen', 'golden')");
	});
	// Old rows go in batches (one DELETE of every row is one huge transaction); so does a
	// job's undo journal (store.ts blk_undo), which describes the old disk, not this one.
	for (const t of ["blk", "blk_undo", "blk_pool"]) {
		if (!sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length) continue;
		for (;;) {
			if (!sql.exec(`SELECT n FROM ${t} LIMIT 1`).toArray().length) break;
			sql.exec(`DELETE FROM ${t} WHERE n IN (SELECT n FROM ${t} LIMIT 4096)`);
			await storage.sync();
		}
	}
	let fetchMs = 0;
	const fetchChunk = async (i: number): Promise<Uint8Array> => {
		const t = Date.now();
		const o = await bucket.get(`${base}c${i}`);
		if (!o) throw new Error(`golden ${name}: chunk ${i} missing`);
		const b = await gz(new Uint8Array(await o.arrayBuffer()), "gunzip");
		fetchMs += Date.now() - t;
		return b;
	};
	let next = m.chunks > 0 ? fetchChunk(0) : undefined;
	let rows = 0;
	for (let i = 0; i < m.chunks; i++) {
		const buf = await next!;
		next = i + 1 < m.chunks ? fetchChunk(i + 1) : undefined;
		const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), count = dv.getUint32(0, true);
		let off = 4 + count * 8;
		for (let j = 0; j < count; j += IMPORT_TX) {
			storage.transactionSync(() => {
				for (let k = j; k < Math.min(count, j + IMPORT_TX); k++) {
					const n = dv.getUint32(4 + k * 8, true), len = dv.getUint32(8 + k * 8, true);
					sql.exec("INSERT OR REPLACE INTO blk (n, d) VALUES (?, ?)", n, buf.slice(off, off + len));
					off += len;
				}
			});
			await storage.sync();
		}
		rows += count;
	}
	if (rows !== m.rows) throw new Error(`golden ${name}: imported ${rows} rows, manifest says ${m.rows}`);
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
