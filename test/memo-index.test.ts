// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { MEMO_INDEX_MAX, MEMO_INDEX_TRIES, memoIndexPath, mergeMemoIndex, readMemoIndex } from "../src/ci-server/memo-index.ts";

/** An R2 stand-in with etags and R2's put preconditions (etagMatches, etagDoesNotMatch "*"); `race` runs before a put. */
function bucket() {
	const m = new Map<string, { body: string; etag: string }>();
	let n = 0;
	const b = {
		m, race: null as null | (() => void), puts: 0,
		async get(k: string) { const o = m.get(k); return o === undefined ? null : { etag: o.etag, text: async () => o.body }; },
		async put(k: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
			b.race?.();
			b.puts++;
			const cur = m.get(k), c = opts?.onlyIf;
			if (c?.etagMatches !== undefined && cur?.etag !== c.etagMatches) return null;
			if (c?.etagDoesNotMatch === "*" && cur !== undefined) return null;
			m.set(k, { body, etag: `e${++n}` });
			return {};
		},
	};
	return b;
}
const key = (i: number) => i.toString(16).padStart(64, "0");

test("memo index: absent reads empty; a merge is read back; keys are per (repo, salt)", async () => {
	const b = bucket() as never as R2Bucket;
	const p = await memoIndexPath("https://github.com/a/b", "s1");
	assert.notEqual(p, await memoIndexPath("https://github.com/a/b", "s2"));
	assert.match(p, /^memo\/[^/]+\/idx\/[0-9a-f]{64}\.json$/);
	const r0 = await readMemoIndex(b, p);
	assert.equal(r0.found, false); assert.equal(r0.keys.size, 0);
	const put = await mergeMemoIndex(b, p, new Map([[key(1), 120], [key(2), null]]));
	assert.deepEqual(put, { ok: true, tries: 1, keys: 2, added: 2, error: null });
	const r1 = await readMemoIndex(b, p);
	assert.equal(r1.found, true); assert.equal(r1.keys.get(key(1)), 120); assert.equal(r1.keys.get(key(2)), null); assert.equal(r1.keys.has(key(3)), false);
	const put2 = await mergeMemoIndex(b, p, new Map([[key(2), 7], [key(3), 9]]));
	assert.deepEqual(put2, { ok: true, tries: 1, keys: 3, added: 1, error: null });
	assert.equal((await readMemoIndex(b, p)).keys.get(key(2)), 7);
});

test("memo index: a concurrent merge is not lost (etag retry); bounded size drops the oldest; junk reads empty", async () => {
	const b = bucket();
	const p = await memoIndexPath("r", "s");
	await mergeMemoIndex(b as never as R2Bucket, p, new Map([[key(1), 1]]));
	// Another run merges key 9 between this merge's read and its put, once.
	let once = true;
	b.race = () => { if (!once) return; once = false; const cur = JSON.parse(b.m.get(p)!.body); cur.keys[key(9)] = 9; b.m.set(p, { body: JSON.stringify(cur), etag: "other" }); };
	const put = await mergeMemoIndex(b as never as R2Bucket, p, new Map([[key(2), 2]]));
	b.race = null;
	assert.equal(put.ok, true); assert.equal(put.tries, 2);
	assert.deepEqual([...(await readMemoIndex(b as never as R2Bucket, p)).keys.keys()].sort(), [key(1), key(2), key(9)]);
	// Always losing: gives up after MEMO_INDEX_TRIES, reports it, never throws.
	b.race = () => { const o = b.m.get(p)!; b.m.set(p, { ...o, etag: o.etag + "x" }); };
	const lost = await mergeMemoIndex(b as never as R2Bucket, p, new Map([[key(3), 3]]));
	b.race = null;
	assert.equal(lost.ok, false); assert.equal(lost.tries, MEMO_INDEX_TRIES); assert.match(lost.error ?? "", /precondition/);
	// Size bound: MEMO_INDEX_MAX + 5 keys keep the newest MEMO_INDEX_MAX.
	const big = new Map(Array.from({ length: MEMO_INDEX_MAX + 5 }, (_, i) => [key(1000 + i), i] as const));
	const pb = await memoIndexPath("r", "big");
	assert.equal((await mergeMemoIndex(b as never as R2Bucket, pb, big)).keys, MEMO_INDEX_MAX);
	const rb = await readMemoIndex(b as never as R2Bucket, pb);
	assert.equal(rb.keys.size, MEMO_INDEX_MAX); assert.equal(rb.keys.has(key(1000)), false); assert.equal(rb.keys.has(key(1000 + MEMO_INDEX_MAX + 4)), true);
	// Not a v1 index of 64-hex keys: empty (every task runs), not an error.
	b.m.set(pb, { body: JSON.stringify({ v: 1, keys: { nothex: 1, [key(5)]: "x" } }), etag: "j" });
	assert.deepEqual([...(await readMemoIndex(b as never as R2Bucket, pb)).keys], [[key(5), null]]);
	b.m.set(pb, { body: "{", etag: "j2" });
	assert.equal((await readMemoIndex(b as never as R2Bucket, pb)).keys.size, 0);
});
