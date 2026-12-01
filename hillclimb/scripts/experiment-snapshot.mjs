// Checkpoint a 96 MiB guest via /job, measure snapBytes, then compress the
// persisted jobsnap rows with gzip and brotli (CompressionStream built-ins only).
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { jobStart, jobStatus, writeJson, OUT, ROOT } from "./lib.mjs";
import { DatabaseSync } from "node:sqlite";

const VM = process.env.HC_VM ?? "hc-snap";
const MEM = Number(process.env.HC_MEM ?? 96);
// Burn enough CPU that we cross a short budget and hop (checkpoint mid-job).
const burn = `dd if=/dev/zero of=/tmp/burn.bin bs=1024 count=8192 2>/dev/null; i=0; while [ $i -lt 12 ]; do sha256sum /tmp/burn.bin >/dev/null; i=$((i+1)); done; echo burned`;

console.log(`starting job on ${VM} mem=${MEM} (budget 8s, expect a checkpoint hop)`);
const start = await jobStart(VM, { cmds: [burn, "echo hop-2", "uname -a"], memoryMiB: MEM, budgetMs: 8000, timeoutSec: 180, maxHops: 3, swap: 0 });
console.log("started", start);
const id = start.id ?? start.job ?? start.body?.id;
const t0 = Date.now();
let status;
for (;;) {
	status = await jobStatus(VM, typeof id === "string" ? id : undefined);
	const st = status.state ?? status.body?.state ?? status.status ?? status;
	process.stdout.write(`  status ${JSON.stringify(st).slice(0, 200)}\n`);
	if (["done", "error", "cancelled", "failed"].includes(status.state) || ["done", "error", "cancelled", "failed"].includes(status.body?.state)) break;
	if (Date.now() - t0 > 240_000) { console.error("timeout waiting for job"); break; }
	await new Promise((r) => setTimeout(r, 2000));
}
writeJson(join(OUT, "experiments", "snapshot-job.json"), status);

// Find jobsnap blobs in the local persist SQLite (miniflare / wrangler state).
function findDbs(dir, acc = []) {
	let ents = [];
	try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
	for (const e of ents) {
		const p = join(dir, e.name);
		if (e.isDirectory()) findDbs(p, acc);
		else if (e.isFile() && (e.name.endsWith(".sqlite") || e.name.endsWith(".sqlite3") || e.name === "db.sqlite")) acc.push(p);
	}
	return acc;
}
const stateDir = join(ROOT, "state");
const dbs = findDbs(stateDir);
const found = [];
for (const dbPath of dbs) {
	let db;
	try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { continue; }
	try {
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
		if (!tables.includes("jobsnap")) continue;
		const rows = db.prepare("SELECT slot, i, length(d) AS n FROM jobsnap ORDER BY slot, i").all();
		if (!rows.length) continue;
		const slots = {};
		for (const r of rows) {
			(slots[r.slot] ??= { rows: 0, bytes: 0 });
			slots[r.slot].rows++;
			slots[r.slot].bytes += r.n;
		}
		// dump the current (largest) slot
		const slot = Number(Object.entries(slots).sort((a, b) => b[1].bytes - a[1].bytes)[0][0]);
		const blobs = db.prepare("SELECT d FROM jobsnap WHERE slot = ? ORDER BY i").all(slot);
		const parts = blobs.map((b) => Buffer.from(b.d));
		const raw = Buffer.concat(parts);
		found.push({ dbPath, tables, slots, slot, bytes: raw.length, raw });
	} catch (e) {
		// ignore
	} finally {
		try { db.close(); } catch {}
	}
}

async function compress(algo, buf) {
	const t0 = performance.now();
	const cs = new CompressionStream(algo);
	const ab = await new Response(new Blob([buf]).stream().pipeThrough(cs)).arrayBuffer();
	return { algo, inBytes: buf.length, outBytes: ab.byteLength, ms: +(performance.now() - t0).toFixed(2), ratio: +(ab.byteLength / buf.length).toFixed(4) };
}

const report = { label: "local-miniflare", at: new Date().toISOString(), jobStart: start, jobStatus: status, dbs: dbs.length, snaps: [] };
if (!found.length) {
	console.warn("no jobsnap rows found in persist SQLite — compression will use a note only");
} else {
	const dir = join(OUT, "experiments", "snaps");
	mkdirSync(dir, { recursive: true });
	for (const s of found) {
		console.log(`found snapshot ${s.bytes} B in ${s.dbPath} slot=${s.slot}`);
		const gz = await compress("gzip", s.raw);
		const br = await compress("brotli", s.raw);
		// also deflate
		const df = await compress("deflate", s.raw);
		report.snaps.push({ dbPath: s.dbPath, slot: s.slot, slots: s.slots, rawBytes: s.bytes, gzip: gz, brotli: br, deflate: df });
		console.log(JSON.stringify({ rawBytes: s.bytes, gzip: gz, brotli: br, deflate: df }, null, 2));
		// do not keep the raw snapshot on disk (tens of MB); keep compressed samples only if small
		writeFileSync(join(dir, `snap-slot${s.slot}.meta.json`), JSON.stringify({ rawBytes: s.bytes, gzip: gz, brotli: br, deflate: df }, null, 2));
	}
}
writeJson(join(OUT, "experiments", "snapshot-compress.json"), report);
console.log(`wrote ${join(OUT, "experiments", "snapshot-compress.json")}`);
