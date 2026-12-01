// Shared helpers for hillclimb benches. Local miniflare only.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(ROOT, "..");
export const OUT = join(ROOT, "out");
export const WORKLOADS = join(ROOT, "workloads");

export function loadTokens() {
	const p = join(ROOT, "tokens.env");
	const env = {};
	for (const line of readFileSync(p, "utf8").split(/\n/)) {
		const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
		if (m) env[m[1]] = m[2];
	}
	if (!env.RUN_TOKEN || !env.URL) throw new Error("hillclimb/tokens.env must have URL and RUN_TOKEN");
	return env;
}

/** POST /run/<vm>: reply is keep-alive newlines then one JSON document. */
export async function run(vm, cmds, extra = {}, { timeoutMs } = {}) {
	const { URL, RUN_TOKEN } = loadTokens();
	const ac = new AbortController();
	const t = setTimeout(() => ac.abort(), timeoutMs ?? 600_000);
	const t0 = Date.now();
	let r, text;
	try {
		r = await fetch(`${URL.replace(/\/$/, "")}/run/${vm}`, {
			method: "POST",
			headers: { authorization: `Bearer ${RUN_TOKEN}`, "content-type": "application/json" },
			body: JSON.stringify({ cmds, outMax: extra.outMax ?? 20000, timeoutSec: extra.timeoutSec ?? 600, ...extra }),
			signal: ac.signal,
		});
		text = (await r.text()).trim();
	} finally {
		clearTimeout(t);
	}
	const wallMs = Date.now() - t0;
	if (!r.ok) {
		const err = new Error(`/run/${vm} ${r.status}: ${text.slice(0, 400)}`);
		err.status = r.status;
		err.body = text;
		throw err;
	}
	const j = JSON.parse(text);
	j._wallMs = wallMs;
	return j;
}

export function cmdOf(j, i = 0) {
	return (j.results ?? [])[i] ?? {};
}

export function writeJson(path, obj) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(obj, null, 2) + "\n");
	return path;
}

export function brief(j) {
	return {
		ok: !!j.done,
		error: j.error,
		failed: j.failed,
		elapsedMs: j.elapsedMs,
		bootMs: j.bootMs,
		wallMs: j._wallMs,
		memoryMiB: j.memoryMiB,
		memoryAsked: j.memoryAsked,
		isolate: j.isolate,
		evicted: j.evicted,
		swap: j.swap,
		disk: j.disk,
		synced: j.synced,
		results: (j.results ?? []).map((r) => ({
			cmd: String(r.cmd ?? "").slice(0, 120),
			code: r.code,
			state: r.state,
			ms: r.ms,
			insns: r.insns,
			mips: r.mips,
			out: String(r.out ?? "").slice(-800),
		})),
	};
}

export async function getKprof(name) {
	const { URL, RUN_TOKEN } = loadTokens();
	const r = await fetch(`${URL.replace(/\/$/, "")}/kprof/${name}`, {
		headers: { authorization: `Bearer ${RUN_TOKEN}` },
	});
	if (!r.ok) throw new Error(`/kprof/${name} ${r.status}: ${await r.text()}`);
	return Buffer.from(await r.arrayBuffer());
}

export async function jobStart(vm, spec) {
	const { URL, RUN_TOKEN } = loadTokens();
	const r = await fetch(`${URL.replace(/\/$/, "")}/job/${vm}`, {
		method: "POST",
		headers: { authorization: `Bearer ${RUN_TOKEN}`, "content-type": "application/json" },
		body: JSON.stringify(spec),
	});
	const j = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(`/job/${vm} ${r.status}: ${JSON.stringify(j).slice(0, 400)}`);
	return j;
}

export async function jobStatus(vm, id) {
	const { URL, RUN_TOKEN } = loadTokens();
	const path = id ? `/job/${vm}/${id}` : `/job/${vm}`;
	const r = await fetch(`${URL.replace(/\/$/, "")}${path}`, {
		headers: { authorization: `Bearer ${RUN_TOKEN}` },
	});
	return r.json();
}

export function median(xs) {
	const a = [...xs].sort((x, y) => x - y);
	if (!a.length) return null;
	const m = Math.floor(a.length / 2);
	return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function fmtMs(ms) {
	if (ms == null || !Number.isFinite(ms)) return "n/a";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	if (ms < 10_000) return `${(ms / 1000).toFixed(2)} s`;
	return `${(ms / 1000).toFixed(1)} s`;
}

export function slowdown(guestMs, nativeMs) {
	if (!nativeMs || !guestMs) return null;
	return +(guestMs / nativeMs).toFixed(1);
}
