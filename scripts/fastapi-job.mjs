#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Run shell commands in a VM's guest as a job (POST /job/<vm>) and print the output. URL and RUN_TOKEN from env.
// usage: node scripts/fastapi-job.mjs <vm> '<cmd>' ['<cmd>' ...]
const { URL: url, RUN_TOKEN: token } = process.env;
const [vm, ...cmds] = process.argv.slice(2);
if (!url || !token || !vm || !cmds.length) { console.error("usage: URL=... RUN_TOKEN=... fastapi-job.mjs <vm> <cmd>..."); process.exit(2); }
const auth = { authorization: `Bearer ${token}` };
const r = await fetch(`${url}/job/${vm}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ memoryMiB: 96, swap: 1024, timeoutSec: 3600, budgetMs: 240000, maxHops: 30, cmds, outMax: 60000 }) });
const j = await r.json();
const id = j.id ?? j.job?.id;
if (!id) { console.log(JSON.stringify(j)); process.exit(1); }
for (;;) {
	await new Promise((res) => setTimeout(res, 3000));
	const s = await (await fetch(`${url}/job/${vm}/${id}`, { headers: auth })).json(); const st = s.job ?? s;
	if (st.state !== "running") {
		console.log(String(st.outTail ?? st.out ?? ""));
		console.error(JSON.stringify({ state: st.state, rc: st.rc, error: st.error }));
		process.exit(st.state === "done" && st.rc === 0 ? 0 : 1);
	}
}
