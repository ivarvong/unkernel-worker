// SPDX-License-Identifier: MIT
// The memo index: one R2 object per (repo, salt) listing the memo keys whose task passed, with each pass's ms. A run
// reads it once instead of one JobMemo lookup per task (143 lookups took 1.7-3.0 s, prod 2026-12-04),
// and merges its own passes into it when it finishes. The per-key memo/<key>.json objects stay the store a fill
// writes; the index is the run's view of them. A key the index lacks (a lost merge, or a run still going) is a miss:
// the task runs again, which costs time and never a wrong pass.
import { CACHE_VERSION } from "./cache-version.ts";

/** At most this many keys per index (about 75 B each in JSON, so at most ~600 KB); past it the oldest are dropped. */
export const MEMO_INDEX_MAX = 8192;
/** Merge attempts at run end (conditional put on the etag read); after the last, the merge is given up and counted. */
export const MEMO_INDEX_TRIES = 4;

type Bucket = Pick<R2Bucket, "get" | "put">;
type IndexBody = { v: 1; keys: Record<string, number | null> };
export type IndexRead = { found: boolean; keys: ReadonlyMap<string, number | null>; bytes: number; etag: string | null };
export type IndexPut = { ok: boolean; tries: number; keys: number; added: number; error: string | null };

const sha256 = async (s: string): Promise<string> => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const HEX64 = /^[0-9a-f]{64}$/;

export const memoIndexPath = async (repo: string, salt: string): Promise<string> => `memo/${CACHE_VERSION}/idx/${await sha256(JSON.stringify([repo, salt]))}.json`;

/** Parse an index body; anything that is not a v1 index of 64-hex keys reads as empty (every task runs). */
const parse = (text: string): Map<string, number | null> => {
	const v = ((): unknown => { try { return JSON.parse(text); } catch { return null; } })();
	const keys = v !== null && typeof v === "object" && (v as IndexBody).v === 1 && typeof (v as IndexBody).keys === "object" && (v as IndexBody).keys !== null ? (v as IndexBody).keys : {};
	return new Map(Object.entries(keys).flatMap(([k, ms]) => (HEX64.test(k) ? [[k, typeof ms === "number" ? ms : null] as const] : [])));
};

/** Read the index. An absent object is an empty index; an R2 error is thrown (the caller falls back to per-key lookups). */
export async function readMemoIndex(r2: Bucket, path: string): Promise<IndexRead> {
	const o = await r2.get(path);
	if (o === null) return { found: false, keys: new Map(), bytes: 0, etag: null };
	const text = await o.text();
	return { found: true, keys: parse(text), bytes: text.length, etag: o.etag };
}

/** Merge passes into the index: read, add, drop the oldest past MEMO_INDEX_MAX, put only if the etag is unchanged
 * (or the object still absent), at most MEMO_INDEX_TRIES times. */
export async function mergeMemoIndex(r2: Bucket, path: string, passes: ReadonlyMap<string, number | null>): Promise<IndexPut> {
	if (passes.size === 0) return { ok: true, tries: 0, keys: 0, added: 0, error: null };
	let error: string | null = null;
	for (let n = 1; n <= MEMO_INDEX_TRIES; n++) {
		try {
			const cur = await readMemoIndex(r2, path);
			const keys = new Map(cur.keys);
			let added = 0;
			// Re-insert at the end: a key this run passed again counts as new for the oldest-first drop.
			for (const [k, ms] of passes) { if (!keys.has(k)) added++; keys.delete(k); keys.set(k, ms); }
			for (const k of keys.keys()) { if (keys.size <= MEMO_INDEX_MAX) break; keys.delete(k); }
			const body: IndexBody = { v: 1, keys: Object.fromEntries(keys) };
			const onlyIf: R2Conditional = cur.etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: cur.etag };
			const res = await r2.put(path, JSON.stringify(body), { onlyIf, httpMetadata: { contentType: "application/json" } });
			if (res !== null) return { ok: true, tries: n, keys: keys.size, added, error: null };
			error = "precondition failed (another run merged first)";
		} catch (e) { error = String((e as Error).message ?? e).slice(0, 300); }
	}
	return { ok: false, tries: MEMO_INDEX_TRIES, keys: 0, added: 0, error };
}
