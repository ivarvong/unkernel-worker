#!/usr/bin/env node
// Provision the FastAPI + Postgres guest on VM <vm> (docs/fastapi/README.md): writes guest/fastapi/* to /data/app
// and runs provision.sh as a /job (save-and-resume across 300 s CPU hops). URL and RUN_TOKEN from env, never printed.
// usage: node scripts/fastapi-provision.mjs <vm> [layout]   (layout: store.ts Layout for a NEW disk, e.g. c64, log4)
// APP_ONLY=1: only write the files (and /data/web/start.sh); stop the web kernel first (POST /vm/<vm>/web/stop).
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, layout] = process.argv.slice(2);
if (!url || !token || !vm) { console.error("usage: URL=... RUN_TOKEN=... fastapi-provision.mjs <vm> [layout]"); process.exit(2); }
const auth = { authorization: `Bearer ${token}` };
const dir = new URL("../guest/fastapi/", import.meta.url);
// Gzipped: the job's script (every command, twice with its echo) goes in one kwtty OPEN frame of at most 64 KiB.
const put = ["app.py", "start.sh", "stop.sh", "pg.conf", "provision.sh"].map((f) =>
	`printf %s ${gzipSync(readFileSync(new URL(f, dir)), { level: 9 }).toString("base64")} | base64 -d | gunzip > /data/app/${f}`);
const cmds = [
	"sudo mkdir -p /data/app && sudo chown user:user /data/app",
	...put,
	"chmod 755 /data/app/*.sh",
	process.env.APP_ONLY === "1" ? "sudo cp /data/app/start.sh /data/app/stop.sh /data/web/ && echo app_only_ok" : "sh /data/app/provision.sh",
];
const t0 = Date.now();
const r = await fetch(`${url}/job/${vm}`, {
	method: "POST", headers: { ...auth, "content-type": "application/json" },
	body: JSON.stringify({ memoryMiB: 96, swap: 1024, timeoutSec: 7200, budgetMs: 240000, maxHops: 60, cmds, outMax: 20000, ...(layout ? { disk: { layout } } : {}) }),
});
const j = await r.json();
const id = j.id ?? j.job?.id;
if (!id) { console.log(JSON.stringify(j)); process.exit(1); }
console.log(`job ${id}`);
for (;;) {
	await new Promise((res) => setTimeout(res, 10000));
	const s = await (await fetch(`${url}/job/${vm}/${id}`, { headers: auth })).json();
	const st = s.job ?? s;
	process.stdout.write(`\r${Math.round((Date.now() - t0) / 1000)}s state=${st.state} hops=${st.hops}   `);
	if (st.state !== "running") {
		console.log(`\n${JSON.stringify({ state: st.state, rc: st.rc, hops: st.hops, wallS: Math.round((Date.now() - t0) / 1000), error: st.error }, null, 1)}`);
		console.log(String(st.outTail ?? st.out ?? "").slice(-3000));
		process.exit(st.state === "done" && st.rc === 0 ? 0 : 1);
	}
}
