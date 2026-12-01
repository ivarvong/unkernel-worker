// SPDX-License-Identifier: MIT
// Layered disk images. A layer is an immutable disk image made by one recipe step on top of its parent
// (base image -> toolchain -> dependencies for a lockfile -> repo at a commit -> ...).
//
// Identity: id = sha256(canonical JSON of {parent id, step, inputs}); inputs are what the step depends on
//   (its commands, the lockfile hash, repo + commit, ...). Same inputs, same id: a lookup is a HEAD of the
//   manifest, no build. A layer may physically be built on another layer than its logical parent (a repo
//   layer on the previous commit's repo layer: a git fetch of the delta); `base` records that one.
// Storage (R2, all write-once):
//   layers/c/k<kib>/<sha256>   one chunk of the disk (kib KiB, trailing zero blocks cut off), named by the
//                              sha256 of its bytes: shared by every layer that has those bytes
//   layers/<id>/manifest.json  parent, base, step, inputs, depth, diff (chunks this layer changed) and the
//                              MERGED map chunk -> sha256 for the whole chain, so a read is one lookup at any
//                              depth; written last, so a layer without one does not exist
//   golden/<name>/manifest.json  an alias, so a layer is also a golden (diskPrepare, pools, reset) by name
// The merged map has one entry per non-zero chunk: at 1 MiB chunks a 4 GiB disk has at most 4096 entries,
// ~300 KiB of JSON (75 bytes each); the isolate holds it once per layer (store.ts readLayerMap). How a chunk's
// bytes are fetched (R2 get, a cache, an RPC) is outside the manifest: only its sha256 is in the map, and every
// read is checked against it (store.ts layerChunks).
// Concurrent builders of one id write the same content-addressed chunks and the same manifest (last write
// wins with equal content for the map; the manifest is never read before it is complete).

import { LAYER_ROOT, diskChunks, layerChunkKey, ownChunks, readLayerMap, r2GoldenSource, sha256Hex, poolOf, type GoldenSource, type LayerMap } from "./store.ts";
import type { GoldenManifest } from "./golden.ts";

/** Chunk size of every layer (KiB): the log layout's golden chunk size (store.ts goldenKibFor). */
export const LAYER_KIB = 1024;
/** Chunk objects checked or written at once. */
const PAR = 8;

export interface LayerManifest extends LayerMap {
	v: 1;
	/** Logical parent (in the id), and the layer this one was physically built on (null: an empty disk). */
	parent: string | null;
	base: string | null;
	step: string;
	inputs: Record<string, string>;
	/** Layers from the root to this one, along `base`. */
	depth: number;
	identity: string;
	gen: string | null;
	/** Chunks this layer wrote or zeroed (ascending), and how many of them were new objects. */
	diff: number[];
	newObjects: number;
	newBytes: number;
	chunks: number;
	/** Only the chunks the build VM wrote were read (a lazy shard of `base`), else the whole disk. */
	dirtyOnly: boolean;
	ms: number;
}

const enc = new TextEncoder();
/** JSON with object keys sorted, so equal inputs give equal bytes. */
export function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
	return JSON.stringify(v);
}

export async function layerId(parent: string | null, step: string, inputs: Record<string, string>): Promise<string> {
	return sha256Hex(enc.encode(canonical({ parent, step, inputs })));
}
export const layerPrefix = (id: string): string => `${LAYER_ROOT}${id}/`;
/** The golden name a layer is known by (diskPrepare, pools). */
export const layerGolden = (id: string): string => `L-${id.slice(0, 40)}`;

export async function layerManifest(bucket: R2Bucket, id: string): Promise<LayerManifest | null> {
	const o = await bucket.get(`${layerPrefix(id)}manifest.json`);
	return o ? o.json<LayerManifest>() : null;
}

/** sha256 over the sorted (chunk, sha256) pairs: one value for the whole image's content. */
export async function mapDigest(map: Record<string, string>): Promise<string> {
	return sha256Hex(enc.encode(Object.keys(map).map(Number).sort((a, b) => a - b).map((c) => `${c}:${map[String(c)]}\n`).join("")));
}

export interface ExportLayer { parent: string | null; base: string | null; step: string; inputs: Record<string, string> }

/**
 * Export this object's data disk as a layer: only chunks whose sha256 differs from `base`'s map are new
 * objects (HEAD first: content addressed, write-once). If the disk is a lazy shard of `base`, only chunks it
 * wrote are read; otherwise every chunk is read and compared. Idempotent: an existing layer is returned.
 */
export async function exportLayer(storage: DurableObjectStorage, bucket: R2Bucket, src: GoldenSource | null, x: ExportLayer): Promise<LayerManifest & { existed: boolean }> {
	const t0 = Date.now(), id = await layerId(x.parent, x.step, x.inputs);
	const have = await layerManifest(bucket, id);
	if (have) return { ...have, existed: true };
	const sql = storage.sql;
	const meta = new Map(sql.exec("SELECT k, v FROM meta").toArray().map((r) => [r.k as string, r.v as string]));
	const identity = meta.get("identity");
	if (!identity) throw new Error("this object has no data disk");
	const bm = x.base ? await layerManifest(bucket, x.base) : null;
	if (x.base && !bm) throw new Error(`base layer ${x.base.slice(0, 12)} does not exist`);
	const pool = poolOf(sql);
	const onBase = !!bm && pool?.lazy?.prefix === layerPrefix(bm.id);
	const map: Record<string, string> = { ...(bm?.map ?? {}) };
	const only = onBase ? ownChunks(sql, LAYER_KIB) : null;
	// Without a lazy base every chunk is read: chunks of the base that are gone now must leave the map.
	const seen = new Set<number>();
	const diff: number[] = [];
	let newObjects = 0, newBytes = 0;
	const inflight = new Set<Promise<void>>();
	for await (const [c, buf] of diskChunks(storage, src, LAYER_KIB, only)) {
		seen.add(c);
		let len = buf.length;
		while (len > 0 && isZero(buf.subarray(len - 4096, len))) len -= 4096;
		const key = String(c);
		if (!len) { if (key in map) { delete map[key]; diff.push(c); } continue; }
		const data = buf.slice(0, len), sha = await sha256Hex(data);
		if (map[key] === sha) continue;
		map[key] = sha;
		diff.push(c);
		const p = (async () => {
			if (await bucket.head(layerChunkKey(LAYER_KIB, sha))) return;
			await bucket.put(layerChunkKey(LAYER_KIB, sha), data);
			newObjects++; newBytes += data.length;
		})().finally(() => { inflight.delete(p); });
		inflight.add(p);
		if (inflight.size >= PAR) await Promise.race(inflight);
	}
	await Promise.all(inflight);
	if (!only) for (const k of Object.keys(map)) if (!seen.has(Number(k))) { delete map[k]; diff.push(Number(k)); }
	diff.sort((a, b) => a - b);
	const at = new Date().toISOString();
	const m: LayerManifest = { v: 1, id, kib: LAYER_KIB, map, sha256: await mapDigest(map), bytes: 0, at, parent: x.parent, base: x.base, step: x.step, inputs: x.inputs,
		depth: (bm?.depth ?? 0) + 1, identity, gen: meta.get("gen") ?? null, diff, newObjects, newBytes, chunks: Object.keys(map).length, dirtyOnly: onBase, ms: 0 };
	m.bytes = newBytes + (bm?.bytes ?? 0);
	m.ms = Date.now() - t0;
	// The manifest last: a layer exists only once every chunk it names does.
	await bucket.put(`${layerPrefix(id)}manifest.json`, JSON.stringify(m));
	await writeAlias(bucket, m);
	return { ...m, existed: false };
}

/** golden/<L-id>/manifest.json naming the layer's prefix, so every golden path (diskPrepare, pools) takes it. */
export async function writeAlias(bucket: R2Bucket, m: LayerManifest, name = layerGolden(m.id)): Promise<GoldenManifest> {
	const g: GoldenManifest & { layer: string } = { name, identity: m.identity, gen: m.gen, rows: 0, bytes: m.bytes, packed: 0, chunks: 0, at: m.at, ms: m.ms, prefix: layerPrefix(m.id), layouts: [m.kib], sha256: m.sha256, layer: m.id };
	await bucket.put(`golden/${name}/manifest.json`, JSON.stringify(g));
	return g;
}

/** The layer a golden manifest names, if it is an alias. */
export function aliasLayer(g: GoldenManifest): string | null {
	const l = (g as GoldenManifest & { layer?: unknown }).layer;
	return typeof l === "string" && /^[0-9a-f]{64}$/.test(l) ? l : null;
}

/** Each non-zero 4 KiB block of a layer, ascending, every chunk checked against its sha256 (store.ts layerChunks). */
export async function eachLayerBlock(bucket: R2Bucket, id: string, f: (n: number, d: Uint8Array) => Promise<void>): Promise<number> {
	const m = await readLayerMap(bucket, layerPrefix(id));
	if (!m) throw new Error(`no layer ${id.slice(0, 12)}`);
	const src = r2GoldenSource(bucket), cs = Object.keys(m.map).map(Number).sort((a, b) => a - b), bpc = (m.kib * 1024) / 4096;
	let rows = 0;
	for (let i = 0; i < cs.length; i += PAR) {
		const part = cs.slice(i, i + PAR), bufs = await src.chunks(layerPrefix(id), m.kib, part);
		for (let k = 0; k < part.length; k++) {
			const b = bufs[k] ?? new Uint8Array(0);
			for (let o = 0; o + 4096 <= b.length; o += 4096) {
				const d = b.subarray(o, o + 4096);
				if (isZero(d)) continue;
				rows++;
				await f((part[k] ?? 0) * bpc + o / 4096, d);
			}
		}
	}
	return rows;
}

/**
 * Layers no root reaches: every layer in the bucket minus the chains (along `base` and `parent`) of `roots`.
 * Dry run unless `apply`: deleting removes manifests only of unreferenced layers (and their aliases); chunk
 * objects no remaining map names are listed, and deleted with `apply` too.
 */
export async function layerGc(bucket: R2Bucket, roots: string[], apply = false): Promise<{ layers: number; keep: string[]; drop: string[]; chunks: number; dropChunks: number; dropBytes: number; applied: boolean }> {
	const ids: string[] = [];
	let cursor: string | undefined;
	do {
		const l = await bucket.list({ prefix: LAYER_ROOT, delimiter: "/", cursor });
		for (const p of l.delimitedPrefixes) { const id = p.slice(LAYER_ROOT.length, -1); if (/^[0-9a-f]{64}$/.test(id)) ids.push(id); }
		cursor = l.truncated ? l.cursor : undefined;
	} while (cursor);
	const manifests = new Map<string, LayerManifest>();
	for (const id of ids) { const m = await layerManifest(bucket, id); if (m) manifests.set(id, m); }
	const keep = new Set<string>();
	const walk = (id: string | null) => { while (id && !keep.has(id)) { keep.add(id); const m = manifests.get(id); walk(m?.parent ?? null); id = m?.base ?? null; } };
	for (const r of roots) walk(r);
	const drop = [...manifests.keys()].filter((id) => !keep.has(id));
	const live = new Set<string>();
	for (const id of keep) for (const sha of Object.values(manifests.get(id)?.map ?? {})) live.add(sha);
	const dead: Array<{ key: string; size: number }> = [];
	let chunks = 0;
	cursor = undefined;
	do {
		const l = await bucket.list({ prefix: `${LAYER_ROOT}c/`, cursor });
		for (const o of l.objects) { chunks++; if (!live.has(o.key.slice(o.key.lastIndexOf("/") + 1))) dead.push({ key: o.key, size: o.size }); }
		cursor = l.truncated ? l.cursor : undefined;
	} while (cursor);
	if (apply) {
		for (const id of drop) await bucket.delete([`${layerPrefix(id)}manifest.json`, `golden/${layerGolden(id)}/manifest.json`]);
		for (let i = 0; i < dead.length; i += 500) await bucket.delete(dead.slice(i, i + 500).map((d) => d.key));
	}
	return { layers: manifests.size, keep: [...keep].filter((id) => manifests.has(id)), drop, chunks, dropChunks: dead.length, dropBytes: dead.reduce((s, d) => s + d.size, 0), applied: apply };
}

function isZero(b: Uint8Array): boolean {
	const w = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
	for (let i = 0; i < w.length; i++) if (w[i]) return false;
	return true;
}
