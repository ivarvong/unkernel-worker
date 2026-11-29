// SPDX-License-Identifier: MIT
// HTML pages of the CI platform (behind the same token gate as the API; ?t=<RUN_TOKEN> once sets a cookie).
//   /ci/ui                       repos, recent runs, goldens, events
//   /ci/ui/repo/<owner>/<name>   runs of one repo, with the Actions comparison
//   /ci/ui/run/<id>              one run: every job, attempts, logs, artifacts, rerun buttons
//   /ci/ui/agreement             our verdict and wall time against GitHub Actions'
import type { JobView } from "./registry.ts";
import type { ActionsRun } from "./github.ts";

/**
 * View keys (read-only, HMAC of RUN_TOKEN over a scope; routes.ts): every link carries the key of what it shows,
 * so a page never needs, and never leaks, the token. Actions (rerun) are POSTs that carry the token in the body.
 */
export interface Keys { index: string; run(id: string): string; repo(repo: string): string; ci(ciRun: string): string }
let K: Keys = { index: "", run: () => "", repo: () => "", ci: () => "" };
export function useKeys(k: Keys): void { K = k; }
const q = (v: string) => (v ? `?v=${v}` : "");

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const dur = (ms: unknown) => {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
	const s = Math.round(ms / 1000);
	return s < 90 ? `${s} s` : s < 5400 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${(s / 3600).toFixed(1)} h`;
};
const ago = (t: unknown) => {
	if (typeof t !== "number" || !t) return "";
	const s = Math.round((Date.now() - t) / 1000);
	return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const bytes = (n: unknown) => typeof n !== "number" ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MiB` : `${(n / 1073741824).toFixed(2)} GiB`;
const STATE_CLASS: Record<string, string> = { pass: "ok", success: "ok", done: "mute", fail: "bad", failure: "bad", limit: "lim", infra: "warn", error: "bad", running: "run", queued: "mute", building: "run", ready: "mute", cancelled: "mute", in_progress: "run", completed: "mute" };
const badge = (s: unknown) => `<span class="b ${STATE_CLASS[String(s)] ?? "mute"}">${esc(s ?? "-")}</span>`;
const short = (sha: unknown) => esc(String(sha ?? "").slice(0, 10));

function shell(title: string, body: string, refresh = 0): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}<title>${esc(title)}</title>
<style>
:root{--bg:#ffffff;--fg:#1f2328;--mute:#59636e;--line:#d1d9e0;--card:#f6f8fa;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700;--lim:#8250df;--run:#0969da;--link:#0969da}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0d1117;--fg:#e6edf3;--mute:#9198a1;--line:#3d444d;--card:#151b23;--ok:#3fb950;--bad:#f85149;--warn:#d29922;--lim:#ab7df8;--run:#4493f8;--link:#4493f8}}
:root[data-theme="dark"]{--bg:#0d1117;--fg:#e6edf3;--mute:#9198a1;--line:#3d444d;--card:#151b23;--ok:#3fb950;--bad:#f85149;--warn:#d29922;--lim:#ab7df8;--run:#4493f8;--link:#4493f8}
*{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px;max-width:1400px}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}
.mutetext{color:var(--mute)}.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:6px}table{border-collapse:collapse;width:100%}
td,th{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top;white-space:nowrap}td.w{white-space:normal;min-width:16ch}th{color:var(--mute);font-weight:500;background:var(--card)}tr:last-child td{border-bottom:0}
.b{display:inline-block;padding:0 7px;border-radius:10px;font-size:12px;font-weight:600;border:1px solid currentColor}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.lim{color:var(--lim)}.run{color:var(--run)}.mute{color:var(--mute)}
code,pre{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}pre{white-space:pre-wrap;word-break:break-all;background:var(--card);padding:8px;border-radius:6px;max-height:360px;overflow:auto;margin:6px 0}
nav{margin-bottom:12px;color:var(--mute)}nav a{margin-right:12px}.kv{display:flex;flex-wrap:wrap;gap:6px 20px;margin:8px 0}.kv div span{color:var(--mute);margin-right:4px}
button{font:inherit;font-size:12px;padding:2px 10px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}button:hover{border-color:var(--run)}form{display:inline}
</style></head><body><nav><a href="/ci/ui${q(K.index)}">unkernel CI</a><a href="/ci/ui/agreement${q(K.index)}">vs Actions</a></nav>${body}</body></html>`;
}

function actionsCell(a: { state?: string; run?: ActionsRun; error?: string } | null): string {
	if (!a) return `<span class="mutetext">-</span>`;
	if (!a.run) return `<span class="mutetext">${esc(a.state === "none" || a.state === "gone" ? "no run" : a.state ?? "?")}</span>`;
	const r = a.run, c = r.job?.conclusion ?? r.conclusion ?? r.status, ms = r.job?.durationMs ?? r.durationMs;
	return `<a href="${esc(r.url)}">${badge(c)}</a> ${esc(dur(ms))}${r.job ? ` <span class="mutetext">(job ${esc(r.job.name)}; workflow ${esc(dur(r.durationMs))})</span>` : ""}`;
}

function agreeCell(ours: unknown, a: { run?: ActionsRun } | null, partial = false): string {
	if (partial) return `<span class="mutetext">subset (not compared)</span>`;
	const theirs = a?.run?.job?.conclusion ?? a?.run?.conclusion;
	const v = (x: unknown) => x === "pass" || x === "success" ? "pass" : x === "fail" || x === "failure" ? "fail" : null;
	if (!v(ours) || !v(theirs)) return `<span class="mutetext">-</span>`;
	return v(ours) === v(theirs) ? `<span class="ok">agree</span>` : `<span class="bad">DISAGREE</span>`;
}

function runsTable(runs: Array<Record<string, unknown>>, showRepo: boolean): string {
	if (!runs.length) return `<p class="mutetext">No runs yet.</p>`;
	const rows = runs.map((r) => {
		const c = (r.counts ?? {}) as Record<string, number>;
		const status = r.state === "done" ? r.result : r.state;
		return `<tr><td><a href="/ci/ui/run/${esc(r.id)}${q(K.run(String(r.id)))}">${esc(r.id)}</a></td>${showRepo ? `<td><a href="/ci/ui/repo/${esc(r.repo)}${q(K.repo(String(r.repo)))}">${esc(r.repo)}</a></td>` : ""}
<td><a href="https://github.com/${esc(r.repo)}/commit/${esc(r.sha)}"><code>${short(r.sha)}</code></a></td><td class="w">${esc(String(r.commit ?? "").split(" (")[0]!.slice(0, 80))}</td><td>${esc(r.trigger)}</td>
<td>${badge(status)}${r.note ? ` <span class="mutetext">${esc(String(r.note).slice(0, 60))}</span>` : ""}</td><td>${r.jobs ?? ""}${c.pass !== undefined ? ` <span class="mutetext">(${c.pass} pass${c.fail ? `, ${c.fail} fail` : ""}${c.limit ? `, ${c.limit} limit` : ""}${c.infra ? `, ${c.infra} infra` : ""})</span>` : ""}</td>
<td>${esc(dur(r.wallMs))}</td><td>${r.attempts as number > 1 ? r.attempts : ""}</td><td>${actionsCell(r.actions as never)}</td><td>${agreeCell(r.result, r.actions as never, !!r.partial)}</td><td class="mutetext">${esc(ago(r.created))}</td></tr>`;
	}).join("\n");
	return `<div class="wrap"><table><thead><tr><th>run</th>${showRepo ? "<th>repo</th>" : ""}<th>sha</th><th>commit</th><th>trigger</th><th>status</th><th>jobs</th><th>duration</th><th>attempts</th><th>GitHub Actions</th><th>agreement</th><th>created</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function homePage(repos: Array<Record<string, unknown>>, runs: Array<Record<string, unknown>>, events: Array<Record<string, unknown>>, health: Record<string, unknown>): string {
	const rr = repos.map((r) => {
		const g = (r.goldens as Array<Record<string, unknown>>).find((x) => x.state === "current") ?? (r.goldens as Array<Record<string, unknown>>)[0];
		return `<tr><td><a href="/ci/ui/repo/${esc(r.repo)}${q(K.repo(String(r.repo)))}">${esc(r.repo)}</a></td><td>${esc(r.branch)}</td><td>${r.autorun ? "on push (cron)" : "watch only"}</td><td><code>${short(r.last_sha)}</code></td><td class="mutetext">${esc(ago(r.last_poll))}</td><td class="w">${r.poll_error ? `<span class="bad">${esc(r.poll_error)}</span>` : ""}</td><td>${g ? `${esc(g.name)} ${badge(g.state)}` : `<span class="mutetext">none</span>`}</td><td><code>${esc(r.pool)}</code></td></tr>`;
	}).join("");
	const ev = events.slice(0, 25).map((e) => `<tr><td class="mutetext">${esc(String(e.at).slice(5, 19).replace("T", " "))}</td><td>${esc(e.kind)}</td><td class="w"><code>${esc(e.msg)}</code></td></tr>`).join("");
	const h = health as { ok?: boolean; runs?: Record<string, number>; quotas?: Record<string, number>; github?: Record<string, unknown>; lastCron?: string };
	return shell("unkernel CI", `<h1>unkernel CI</h1><div class="kv"><div><span>health</span>${badge(h.ok ? "pass" : "fail")}</div><div><span>running</span>${h.runs?.running ?? 0} / ${h.quotas?.maxConcurrentRuns}</div><div><span>max shards</span>${h.quotas?.maxShardsPerRun}</div><div><span>last cron</span>${esc(h.lastCron ?? "never")}</div><div><span>GitHub API left</span>${esc(h.github?.remaining ?? "?")}/${esc(h.github?.limit ?? "?")}</div></div>
<h2>Repositories</h2><div class="wrap"><table><thead><tr><th>repo</th><th>branch</th><th>trigger</th><th>head</th><th>polled</th><th>poll error</th><th>golden disk</th><th>pool</th></tr></thead><tbody>${rr}</tbody></table></div>
<h2>Recent runs</h2>${runsTable(runs, true)}<h2>Events</h2><div class="wrap"><table><tbody>${ev}</tbody></table></div>`, 30);
}

export function repoPage(repo: string, runs: Array<Record<string, unknown>>): string {
	return shell(`CI ${repo}`, `<h1>${esc(repo)}</h1><p class="mutetext">Every run of this repo, newest first. The Actions column is the GitHub Actions run for the same commit (push event), fetched read-only.</p>${runsTable(runs, false)}`, 30);
}

export function runPage(v: Record<string, unknown>): string {
	const jobs = v.jobs as JobView[];
	const c = (v.counts ?? {}) as Record<string, number>;
	const status = v.state === "done" ? v.result : v.state;
	const finished = !["queued", "building", "ready", "running"].includes(String(v.state));
	const rows = jobs.map((j) => {
		const logs = j.logs.map((l) => `<a href="/ci/blob/${esc(l.key)}${q(K.run(String(v.id)))}">log ${l.n}</a> <span class="mutetext">${esc(bytes(l.bytes))}</span>`).join("<br>");
		const arts = j.artifacts.map((l) => `<a href="/ci/blob/${esc(l.key)}${q(K.run(String(v.id)))}">artifact ${l.n}</a> <span class="mutetext">${esc(bytes(l.bytes))}</span>`).join("<br>");
		const tries = j.tries.length > 1 ? `<br><span class="mutetext">${j.tries.map((t) => `${esc(t.state)}${t.wallMs ? " " + esc(dur(t.wallMs)) : ""}`).join(" → ")}</span>` : "";
		const hist = (j.history as Array<Record<string, unknown>>).map((h) => `${esc(h.at ? String(h.at).slice(11, 19) : "")} shard ${esc(h.shard)} ${esc(h.state)} ${esc(dur(h.ms))} ${esc(h.mem)} MiB${h.hops ? ` ${esc(h.hops)} hops` : ""} ${esc(h.note ?? "")}`).join("\n");
		return `<tr><td><code>${esc(j.name)}</code></td><td>${badge(j.state)}${tries}</td><td>${esc(dur(j.wallMs))}</td><td>${j.attempts}</td><td>${esc(j.mode)} · ${j.mem} MiB</td><td>${j.shard ?? ""}</td>
<td>${logs || `<span class="mutetext">-</span>`}</td><td>${arts}</td><td class="w">${esc(j.note)}<details><summary class="mutetext">tail, attempts</summary><pre>${esc(j.tail)}</pre><pre>${hist}</pre></details></td>
<td>${finished ? `<form method="post" action="/ci/ui/run/${esc(v.id)}/rerun"><input type="hidden" name="job" value="${esc(j.name)}"><input type="password" name="token" placeholder="RUN_TOKEN" autocomplete="off" size="10" required><button>rerun</button></form>` : ""}</td></tr>`;
	}).join("\n");
	const cis = (v.ciRuns as Array<Record<string, unknown>>).map((x) => `<tr><td>#${esc(x.seq)}</td><td><a href="/ci/${esc(x.ciRun)}/html${q(K.ci(String(x.ciRun)))}"><code>${esc(x.ciRun)}</code></a></td><td>${esc(x.reason)}</td><td>${badge(x.state)}</td><td>${esc(Object.entries((x.counts ?? {}) as Record<string, number>).map(([k, n]) => `${k} ${n}`).join(", "))}</td><td>${esc(x.shards)}</td><td>${esc(dur(x.wallMs))}</td><td>${esc(dur(x.busyMs))}</td><td>${x.seedMs ? esc(`${dur((x.seedMs as { mean: number }).mean)} mean`) : ""}</td></tr>`).join("");
	const failedN = jobs.filter((j) => j.state !== "pass").length;
	const a = v.actions as { run?: ActionsRun } | null;
	return shell(`CI ${v.id}`, `<h1>${esc(v.repo)} <a href="https://github.com/${esc(v.repo)}/commit/${esc(v.sha)}"><code>${short(v.sha)}</code></a> ${badge(status)}</h1>
<p class="mutetext">${esc(v.commit ?? "")}</p>
<div class="kv"><div><span>run</span><code>${esc(v.id)}</code></div><div><span>trigger</span>${esc(v.trigger)}</div><div><span>jobs</span>${jobs.length} (${esc(Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", "))})</div><div><span>test wall</span>${esc(dur(v.testWallMs))}</div><div><span>busy</span>${esc(dur(v.busyMs))}</div>
<div><span>golden</span><code>${esc(v.golden)}</code></div><div><span>cache key</span><code>${esc(v.cacheKey)}</code></div><div><span>config</span>${esc(v.configSource)}</div><div><span>created</span>${esc(ago(v.created))}</div>${v.note ? `<div><span>note</span>${esc(v.note)}</div>` : ""}</div>
<div class="kv"><div><span>GitHub Actions</span>${actionsCell(a)}</div><div><span>agreement</span>${agreeCell(v.result, a, !!v.partial)}</div></div>
${finished && failedN ? `<form method="post" action="/ci/ui/run/${esc(v.id)}/rerun"><input type="hidden" name="failed" value="1"><input type="password" name="token" placeholder="RUN_TOKEN" autocomplete="off" size="10" required> <button>rerun ${failedN} failed job${failedN > 1 ? "s" : ""}</button></form>` : ""}
<h2>Attempts</h2><div class="wrap"><table><thead><tr><th></th><th>CI run</th><th>reason</th><th>state</th><th>jobs</th><th>shards</th><th>wall</th><th>busy</th><th>seed</th></tr></thead><tbody>${cis}</tbody></table></div>
<h2>Jobs</h2><div class="wrap"><table><thead><tr><th>job</th><th>status</th><th>duration</th><th>attempts</th><th>mode</th><th>shard</th><th>log</th><th>artifacts</th><th>note</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`, finished ? 0 : 20);
}

export function agreementPage(a: Record<string, unknown>): string {
	const t = a.table as Array<Record<string, unknown>>;
	const rows = t.map((r) => `<tr><td><a href="/ci/ui/run/${esc(r.id)}${q(K.run(String(r.id)))}">${esc(r.id)}</a></td><td>${esc(r.repo)}</td><td><code>${short(r.sha)}</code></td><td>${badge(r.ours)}</td><td>${r.actionsUrl ? `<a href="${esc(r.actionsUrl)}">${badge(r.actions ?? "none")}</a>` : badge(r.actions ?? "none")}</td>
<td>${r.partial ? `<span class="mutetext">subset</span>` : r.agree === null ? `<span class="mutetext">-</span>` : r.agree ? `<span class="ok">agree</span>` : `<span class="bad">DISAGREE</span>`}</td><td>${esc(dur(r.oursMs))}</td><td>${esc(dur(r.actionsMs))}${r.actionsJob ? ` <span class="mutetext">(${esc(r.actionsJob)})</span>` : ""}</td><td>${esc(dur(r.actionsWorkflowMs))}</td><td>${r.ratio ? `${r.ratio}x` : ""}</td></tr>`).join("");
	return shell("CI vs Actions", `<h1>unkernel CI against GitHub Actions</h1><p class="mutetext">Per finished run: our verdict and wall time (first shard start to last job end, golden build excluded) against the Actions run for the same commit. Compared ${esc(a.compared)} of ${esc(a.runs)}: ${esc(a.agree)} agree, ${esc(a.disagree)} disagree.</p>
<div class="wrap"><table><thead><tr><th>run</th><th>repo</th><th>sha</th><th>ours</th><th>Actions</th><th>agreement</th><th>our wall</th><th>Actions (compared job)</th><th>Actions workflow</th><th>ratio</th></tr></thead><tbody>${rows}</tbody></table></div>`);
}

export function gcPage(plan: Record<string, unknown>): string {
	const items = plan.items as Array<Record<string, unknown>>;
	const rows = items.map((i) => `<tr><td>${esc(i.kind)}</td><td><code>${esc(i.name)}</code></td><td>${esc(i.repo ?? "")}</td><td>${i.action === "delete" ? `<span class="bad">delete</span>` : `<span class="ok">keep</span>`}</td><td class="w">${esc(i.why)}</td><td>${esc(bytes(i.bytes))} <span class="mutetext">${esc(i.bytesNote ?? "")}</span></td><td>${esc(i.ageDays ?? "")}</td><td>${esc(((i.vms as string[] | undefined) ?? []).length || "")}</td></tr>`).join("");
	return shell("CI GC", `<h1>Garbage collection: ${plan.executed ? "executed" : "dry run"}</h1><p class="mutetext">${esc(JSON.stringify(plan.totals))}</p><div class="wrap"><table><thead><tr><th>kind</th><th>name</th><th>repo</th><th>action</th><th>why</th><th>size</th><th>age (d)</th><th>VMs</th></tr></thead><tbody>${rows}</tbody></table></div>`);
}
