import { readdirSync } from "node:fs";
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { jobStart, jobStatus, writeJson, OUT, ROOT, loadTokens } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc-snap2";
const burn = `dd if=/dev/zero of=/tmp/burn.bin bs=1024 count=8192 2>/dev/null; i=0; while [ $i -lt 8 ]; do sha256sum /tmp/burn.bin >/dev/null; i=$((i+1)); done; echo burned-a`;
const burn2 = `i=0; while [ $i -lt 20 ]; do sha256sum /tmp/burn.bin >/dev/null; i=$((i+1)); done; echo burned-b`;

const start = await jobStart(VM, { cmds: [burn, burn2], memoryMiB: 96, budgetMs: 8000, timeoutSec: 180, maxHops: 4, swap: 0 });
console.log("started", start);
const id = start.id;
const t0 = Date.now();
const stateDir = join(ROOT, "state/v3/do/unkernel-hillclimb-dev-VM");

function findAndDump() {
	for (const n of readdirSync(stateDir)) {
		if (!n.endsWith(".sqlite")) continue;
		const p = join(stateDir, n);
		let db;
		try { db = new DatabaseSync(p, { readOnly: true }); } catch { continue; }
		try {
			const c = db.prepare("SELECT count(*) AS c FROM jobsnap").get();
			if (!c || c.c === 0) { db.close(); continue; }
			const parts = db.prepare("SELECT slot, i, d FROM jobsnap ORDER BY slot, i").all();
			const by = {};
			for (const r of parts) (by[r.slot] ??= []).push(Buffer.from(r.d));
			const best = Object.entries(by).sort((a, b) => Buffer.concat(b[1]).length - Buffer.concat(a[1]).length)[0];
			const raw = Buffer.concat(best[1]);
			db.close();
			return { path: p, slot: Number(best[0]), rows: parts.length, bytes: raw.length, raw };
		} catch {
			try { db.close(); } catch {}
		}
	}
	return null;
}

let status, dumped = null;
while (Date.now() - t0 < 180_000) {
	status = await jobStatus(VM, id);
	const st = status.state ?? status.body?.state;
	const snap = status.snapBytes ?? status.body?.snapBytes;
	const cp = status.checkpoints ?? status.body?.checkpoints;
	console.log(`t=${Date.now() - t0} state=${st} checkpoints=${cp} snapBytes=${snap}`);
	if ((cp && cp > 0) || (snap && snap > 0)) {
		await new Promise((r) => setTimeout(r, 300));
		dumped = findAndDump();
		if (dumped) {
			console.log(`dumped ${dumped.bytes} B from ${dumped.path} slot=${dumped.slot} rows=${dumped.rows}`);
			break;
		}
	}
	if (["done", "error", "cancelled", "failed"].includes(st)) break;
	await new Promise((r) => setTimeout(r, 1000));
}
if (!dumped) dumped = findAndDump();

const { URL, RUN_TOKEN } = loadTokens();
try {
	const r = await fetch(`${URL}/job/${VM}/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${RUN_TOKEN}` } });
	console.log("cancel", r.status);
} catch (e) { console.warn("cancel", e); }

const report = {
	label: "local-miniflare",
	at: new Date().toISOString(),
	jobStart: start,
	lastStatus: status,
	found: dumped ? { path: dumped.path, slot: dumped.slot, rows: dumped.rows, rawBytes: dumped.bytes } : null,
	codecs: [],
};
if (dumped) {
	async function compress(algo, buf) {
		const t0 = performance.now();
		const cs = new CompressionStream(algo);
		const ab = await new Response(new Blob([buf]).stream().pipeThrough(cs)).arrayBuffer();
		return { algo, inBytes: buf.length, outBytes: ab.byteLength, ms: +(performance.now() - t0).toFixed(2), ratio: +(ab.byteLength / buf.length).toFixed(4) };
	}
	for (const algo of ["gzip", "deflate", "brotli"]) {
		const c = await compress(algo, dumped.raw);
		report.codecs.push(c);
		console.log(JSON.stringify(c));
	}
} else {
	console.warn("no jobsnap rows found");
}
writeJson(join(OUT, "experiments", "snapshot-compress.json"), report);
console.log("wrote snapshot-compress.json");
