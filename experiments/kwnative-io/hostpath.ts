// hostpath.ts: CPU of the host half of a guest /data write (CowDisk + SqlStore log layout + index.ts's dirty-cap gate),
// over node:sqlite as a fake DO storage (simulated: Mac SSD SQLite, not DO SQLite). 12.8 MB in 128 KiB writes, then flush.
// Also times compactLog on the dead segments the overwrites leave. Run from the worktree: node <this> [runs]
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
const WT = process.env.WT!;
const { CowDisk, ZeroBase } = await import(`${WT}/unkernel/js/core/block.ts`);
const { SqlStore, compactLog } = await import(`${WT}/src/store.ts`);
const f = new URL("./tmp/hostpath.db", import.meta.url).pathname; for (const s of ["", "-wal", "-shm"]) rmSync(f + s, { force: true });
const db = new DatabaseSync(f); db.exec("PRAGMA journal_mode=WAL");
const conv = (r: Record<string, unknown>) => { for (const k in r) { const v = r[k]; if (v instanceof Uint8Array) r[k] = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); } return r; };
let sqlMs = 0;
const sql = {
	exec(q: string, ...b: unknown[]) {
		const t = performance.now();
		try {
			if (!b.length && q.split(";").filter((s) => s.trim()).length > 1) { db.exec(q); return cursor([], 0); }
			const st = db.prepare(q);
			if (/^\s*(SELECT|WITH|PRAGMA)/i.test(q) || /RETURNING/i.test(q)) return cursor(st.all(...(b as never[])).map(conv), 0);
			const r = st.run(...(b as never[])); return cursor([], Number(r.changes));
		} finally { sqlMs += performance.now() - t; }
	},
	get databaseSize() { return 0; },
};
function cursor(rows: Record<string, unknown>[], w: number) { return { rowsWritten: w, rowsRead: rows.length, toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error("one"); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator]() }; }
let depth = 0;
const storage = { sql, transactionSync<T>(fn: () => T): T { if (depth++) { try { return fn(); } finally { depth--; } } db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { depth--; } }, async sync() {} };
const SIZE = 1 << 30, base = new ZeroBase(SIZE); base.identity = `kwdata:${SIZE}`;
const store = new SqlStore(storage as never, () => new Map(), { layout: "log", saveBytes: 2 << 20 });
store.deferSync = true;
const disk = await new CowDisk(base, { store, log: () => {} }).open({ onMismatch: "clear" });
const cap = 4 << 20, write = disk.write.bind(disk), held = () => disk.mem.size * 4096 + store.inflightBytes;
disk.write = (off: number, v: Uint8Array[]) => held() < cap ? write(off, v) : (async () => { while (held() >= cap) await disk.flush(); await write(off, v); })();
const FILE = 12_814_848, CH = 128 << 10, data = new Uint8Array(CH); for (let i = 0; i < CH; i++) data[i] = (i * 2654435761) >>> 24;
const runs = Number(process.argv[2] ?? 5), at = 64 << 20, out: Record<string, number>[] = [];
for (let r = 0; r < runs; r++) {
	sqlMs = 0; const c0 = process.cpuUsage(), t = performance.now();
	for (let o = 0; o < FILE; o += CH) { data[0] = r; data[1] = o >>> 16; await disk.write(at + o, [data.subarray(0, Math.min(CH, FILE - o))]); }
	await disk.flush(); await store.syncNow();
	const c = process.cpuUsage(c0); out.push({ run: r, wallMs: +(performance.now() - t).toFixed(1), cpuMs: +((c.user + c.system) / 1000).toFixed(1), sqlMs: +sqlMs.toFixed(1) });
}
const sql0 = sqlMs; sqlMs = 0; const t = performance.now();
const cr = await compactLog(storage as never, { minDeadBytes: 1 << 20 });
console.log(JSON.stringify({ runs: out, compact: { ...cr, ms: +(performance.now() - t).toFixed(1), sqlMs: +sqlMs.toFixed(1) }, sql0 }));
