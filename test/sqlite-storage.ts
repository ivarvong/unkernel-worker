// A DurableObjectStorage stand-in over node:sqlite for host tests of src/store.ts: sql.exec (cursor with one(),
// toArray(), rowsWritten, iteration; BLOB columns as ArrayBuffer, as in workerd), transactionSync, sync.
// Every query string is passed to `onQuery`, so a test can count what the code under test asked SQLite for.
import { DatabaseSync } from "node:sqlite";

type Row = Record<string, unknown>;
const asBuffers = (r: Row): Row => {
	for (const k in r) { const v = r[k]; if (v instanceof Uint8Array) r[k] = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); }
	return r;
};
const cursor = (rows: Row[], rowsWritten: number) => ({
	rowsWritten,
	rowsRead: rows.length,
	toArray: () => rows,
	one: () => { if (rows.length !== 1) throw new Error(`one(): ${rows.length} rows`); return rows[0]; },
	[Symbol.iterator]: () => rows[Symbol.iterator](),
});

export function sqliteStorage(db: DatabaseSync, onQuery: (q: string) => void = () => {}) {
	const sql = {
		exec(q: string, ...b: unknown[]) {
			onQuery(q);
			const st = db.prepare(q);
			if (/^\s*SELECT/i.test(q)) return cursor(st.all(...(b as never[])).map(asBuffers), 0);
			return cursor([], Number(st.run(...(b as never[])).changes));
		},
		get databaseSize() { return 0; },
	};
	let depth = 0;
	return {
		sql,
		transactionSync<T>(fn: () => T): T {
			if (depth++) { try { return fn(); } finally { depth--; } }
			db.exec("BEGIN");
			try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { depth--; }
		},
		async sync() {},
	};
}

/** A log-format disk's logical contents straight from the `seg` rows (store.ts header): the newest segment with a block wins; null is zeros. */
export function logContents(db: DatabaseSync): Map<number, Uint8Array | null> {
	const out = new Map<number, Uint8Array | null>();
	for (const r of db.prepare("SELECT m, d FROM seg ORDER BY s").all()) {
		const mb = r.m as Uint8Array, d = r.d as Uint8Array;
		const m = new Uint32Array(mb.buffer.slice(mb.byteOffset, mb.byteOffset + mb.byteLength));
		let slot = 0;
		for (const e of m) {
			const zero = (e & 0x80000000) !== 0;
			out.set(e & 0x7fffffff, zero ? null : d.slice(slot * 4096, slot * 4096 + 4096));
			slot += zero ? 0 : 1;
		}
	}
	return out;
}

/** Seeded bytes (xorshift32), so a block's content names its writer. */
export function seeded(n: number, seed: number): Uint8Array {
	const out = new Uint8Array(n);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
	return out;
}

/** Append one log segment: blocks `bs` with data (or zeros, for numbers in `zero`), as SqlStore writes them. */
export function putSeg(db: DatabaseSync, s: number, bs: number[], zero: ReadonlySet<number> = new Set()): void {
	const m = new Uint32Array(bs.map((b) => (zero.has(b) ? (b | 0x80000000) >>> 0 : b)));
	const live = bs.filter((b) => !zero.has(b));
	const d = new Uint8Array(live.length * 4096);
	live.forEach((b, k) => d.set(seeded(4096, s * 1_000_003 + b), k * 4096));
	db.prepare("INSERT INTO seg (s, m, d) VALUES (?, ?, ?)").run(s, new Uint8Array(m.buffer), d);
}
