#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Provision the FastAPI + Postgres guest on VM <vm> (docs/fastapi/README.md). URL and RUN_TOKEN from env, never printed.
// Files go up as bytes with PUT /run/<vm>/file (one per file, sha256 checked), then one command or job runs:
//   full (default): provision.sh as a /job (packages, initdb; save-and-resume across 300 s CPU hops)
//   APP_ONLY=1:     copy start.sh/stop.sh into /data/web; the next boot is cold (the disk changed, so the RAM
//                   snapshot no longer matches) and start.sh starts the new app. The web kernel is stopped first.
// usage: node scripts/fastapi-provision.mjs <vm> [layout]   (layout: store.ts Layout for a NEW disk, e.g. c64, log4)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, layout] = process.argv.slice(2);
if (!url || !token || !vm) { console.error("usage: URL=... RUN_TOKEN=... fastapi-provision.mjs <vm> [layout]"); process.exit(2); }
const auth = { authorization: `Bearer ${token}` };
const dir = new URL("../guest/fastapi/", import.meta.url);
const FILES = ["app.py", "start.sh", "stop.sh", "pg.conf", "provision.sh"];
const appOnly = process.env.APP_ONLY === "1";

async function call(method, path, body, headers = {}) {
	const r = await fetch(`${url}${path}`, { method, headers: { ...auth, ...headers }, body });
	const text = await r.text();
	const json = text.trim() ? JSON.parse(text.trim().split("\n").at(-1)) : {};
	if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
	return json;
}

async function run(cmd) {
	const r = await call("POST", `/run/${vm}`, JSON.stringify({ cmds: [cmd] }), { "content-type": "application/json" });
	const res = r.results?.[0];
	if (res?.code !== 0) throw new Error(`run ${cmd}: ${JSON.stringify({ code: res?.code, out: String(res?.out ?? "").slice(-300), failed: r.failed })}`);
	return String(res.out ?? "").trim();
}

if (appOnly) console.log("stop:", JSON.stringify(await call("POST", `/vm/${vm}/web/stop`)));
await run("sudo mkdir -p /data/app && sudo chown user:user /data/app");
for (const f of FILES) {
	const bytes = readFileSync(new URL(f, dir));
	const want = createHash("sha256").update(bytes).digest("hex");
	const r = await call("PUT", `/run/${vm}/file?path=/data/app/${f}`, bytes, { "content-type": "application/octet-stream" });
	if (!String(r.out ?? "").startsWith(want)) throw new Error(`${f}: sha256 mismatch (${String(r.out).slice(0, 80)})`);
	console.log(`put /data/app/${f} ${bytes.length} B sha256 ok`);
}
if (appOnly) {
	console.log(await run("sudo mkdir -p /data/web && sudo cp /data/app/start.sh /data/app/stop.sh /data/web/ && echo app_only_ok"));
	process.exit(0);
}
const t0 = Date.now();
const j = await call("POST", `/job/${vm}`, JSON.stringify({ memoryMiB: 96, swap: 1024, timeoutSec: 7200, budgetMs: 240000, maxHops: 60, cmds: ["sh /data/app/provision.sh"], outMax: 20000, ...(layout ? { disk: { layout } } : {}) }), { "content-type": "application/json" });
const id = j.id ?? j.job?.id;
if (!id) { console.log(JSON.stringify(j)); process.exit(1); }
console.log(`job ${id}`);
for (;;) {
	await new Promise((res) => setTimeout(res, 10000));
	const s = await call("GET", `/job/${vm}/${id}`);
	const st = s.job ?? s;
	process.stdout.write(`\r${Math.round((Date.now() - t0) / 1000)}s state=${st.state} hops=${st.hops}   `);
	if (st.state !== "running") {
		console.log(`\n${JSON.stringify({ state: st.state, rc: st.rc, hops: st.hops, wallS: Math.round((Date.now() - t0) / 1000), error: st.error }, null, 1)}`);
		console.log(String(st.outTail ?? st.out ?? "").slice(-3000));
		process.exit(st.state === "done" && st.rc === 0 ? 0 : 1);
	}
}
