#!/usr/bin/env node
// LOCAL only (KOTEL_LOCAL=1 for /vm/<vm>/guest-exec): write amplification of POST /items under a Postgres durability
// mode, from the WAL down to DO SQLite. For each mode: set it (ALTER SYSTEM + reload), then around n POSTs at c take
// pg_stat_wal + pg_stat_io (WAL), /proc/diskstats (guest data disk wdb: writes, sectors, flushes) and GET /vm/<vm>/web
// (this object's SQLite rows written, store saves and bytes). URL, RUN_TOKEN from env. JSON lines on stdout.
// usage: fastapi-wamp.mjs <vm> <n> <c> <mode>...   mode: on | off (synchronous_commit) | nofsync (fsync=off, sync commit off)
import { execFileSync } from "node:child_process";
const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, nArg, cArg, ...modes] = process.argv.slice(2);
const auth = { authorization: `Bearer ${token}` };
const gx = async (cmd) => { const r = await (await fetch(`${url}/vm/${vm}/guest-exec`, { method: "POST", headers: auth, body: JSON.stringify({ cmd, timeoutMs: 60000 }) })).json(); if (r.rc !== 0) throw new Error(`guest: ${r.out}`); return r.out; };
const psql = (sql) => gx(`su postgres -s /bin/sh -c "psql -h /run/postgresql -qAt -F ' '" <<'SQL'\n${sql}\nSQL`);
const SET = { on: ["on", "on"], off: ["off", "on"], nofsync: ["off", "off"] };
const sample = async () => {
	const [wal, io] = (await psql("select wal_records, wal_fpi, wal_bytes from pg_stat_wal;\nselect coalesce(sum(writes),0), coalesce(sum(write_bytes),0), coalesce(sum(fsyncs),0) from pg_stat_io where object = 'wal';")).trim().split("\n").map((l) => l.split(" ").map(Number));
	const ds = (await gx("grep ' wdb ' /proc/diskstats")).trim().split(/\s+/).map(Number);
	const w = await (await fetch(`${url}/vm/${vm}/web`, { headers: auth })).json();
	return { walRecords: wal[0], walFpi: wal[1], walBytes: wal[2], walWrites: io[0], walWriteBytes: io[1], walFsyncs: io[2],
		diskWrites: ds[7], diskBytes: ds[9] * 512, diskFlushes: ds[18], sqliteRows: w.acct.rows, storeSaves: w.store.saves, storeBytes: w.store.bytes, storeBlocks: w.store.blocks };
};
const bench = new URL("./fastapi-bench.mjs", import.meta.url).pathname;
for (const mode of modes) {
	const [sc, fs] = SET[mode];
	await psql(`ALTER SYSTEM SET synchronous_commit = '${sc}';\nALTER SYSTEM SET fsync = '${fs}';\nSELECT pg_reload_conf();`);
	await new Promise((r) => setTimeout(r, 2000));
	const a = await sample();
	const out = JSON.parse(execFileSync(process.execPath, [bench, `${url}/vm/${vm}/http`, "post", cArg, nArg], { env: { ...process.env, AUTH: "1" } }).toString());
	await new Promise((r) => setTimeout(r, 2500));
	const b = await sample(), n = out.n;
	const per = Object.fromEntries(Object.keys(a).map((k) => [k, +((b[k] - a[k]) / n).toFixed(2)]));
	console.log(JSON.stringify({ mode, synchronous_commit: sc, fsync: fs, c: out.c, n, rps: out.rps, p50Ms: out.p50Ms, p99Ms: out.p99Ms, perPost: per }));
}
await psql("ALTER SYSTEM RESET synchronous_commit;\nALTER SYSTEM RESET fsync;\nSELECT pg_reload_conf();");
