// Local-only: record jq 1 MB ident+filter hot pages/blocks + 4 KiB bodies, ASLR off.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run, OUT, writeJson } from "./lib.mjs";
import { parseHot } from "./parse-hot.mjs";

const VM = process.env.HC_VM ?? "hc1";
const ident = "jq . /data/hillclimb/payload-1mb.json >/dev/null && sha256sum /data/hillclimb/payload-1mb.json";
const filter = "jq '[.items[] | select(.ok == true)] | length' /data/hillclimb/payload-1mb.json";

async function once(cmds, tries = 5) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			const j = await run(VM, cmds, { timeoutSec: 180, outMax: 8000 });
			if (j.failed || j.error) {
				const msg = String(j.error ?? JSON.stringify(j.failed ?? j.results?.slice(-1)));
				if (/erofs|ext4 image|selftest|BootError|fetch/i.test(msg) && i + 1 < tries) {
					console.error("retry after boot/fetch:", msg.slice(0, 200));
					await new Promise((r) => setTimeout(r, 2000));
					continue;
				}
			}
			return j;
		} catch (e) {
			last = e;
			const msg = String(e.body ?? e.message ?? e);
			if (/erofs|ext4 image|selftest|BootError|fetch/i.test(msg) && i + 1 < tries) {
				console.error("retry after error:", msg.slice(0, 200));
				await new Promise((r) => setTimeout(r, 2000));
				continue;
			}
			throw e;
		}
	}
	throw last;
}

function stripBodies(hot) {
	if (!hot) return hot;
	const { bodies, ...rest } = hot;
	return { ...rest, nbody: hot.nbody, bodies: bodies ? Object.keys(bodies).length : 0 };
}

function coverageOf(hot) {
	const p = parseHot(hot);
	return p && {
		accounted_insns: p.accounted_insns,
		unique_pages: p.unique_pages,
		unique_blocks: p.unique_blocks,
		page_cover: p.page_cover,
		block_cover: p.block_cover,
		overflow_insns: p.overflow_insns,
	};
}

function union99(runs) {
	const wanted = new Map(); // hash -> {hash, insns, entries}
	for (const { name, hot } of runs) {
		const p = parseHot(hot);
		if (!p) continue;
		const pages = (hot.pages ?? []).map((r) => ({
			hash: r[2], insns: r[3], entries: r[4], body: r[5],
		})).sort((a, b) => b.insns - a.insns);
		const total = pages.reduce((s, x) => s + x.insns, 0);
		let acc = 0;
		for (const pg of pages) {
			acc += pg.insns;
			const prev = wanted.get(pg.hash) ?? { hash: pg.hash, insns: 0, entries: 0, sources: [] };
			prev.insns += pg.insns;
			prev.entries += pg.entries;
			prev.sources.push(name);
			wanted.set(pg.hash, prev);
			if (acc >= 0.99 * total) break;
		}
	}
	return [...wanted.values()].sort((a, b) => b.insns - a.insns);
}

const aslr = "sudo sysctl -w kernel.randomize_va_space=0 && cat /proc/sys/kernel/randomize_va_space && (command -v jq; jq --version)";
console.error("aslr + tools...");
const prep = await once([aslr]);
console.log(JSON.stringify({
	ok: !!prep.done, failed: prep.failed, error: prep.error, bootMs: prep.bootMs,
	out: (prep.results ?? []).map((r) => ({ code: r.code, out: String(r.out ?? "").slice(0, 300) })),
}, null, 2));

const runs = [];
for (const [name, cmd] of [["jq_ident_1mb", ident], ["jq_filter_1mb", filter]]) {
	console.error("run", name);
	const j = await once([aslr, cmd]);
	const entry = (j.results ?? []).find((r) => r.cmd === cmd) ?? (j.results ?? [])[1];
	if (!entry?.hot) {
		console.error("no hot on", name, JSON.stringify({
			failed: j.failed, error: j.error,
			results: (j.results ?? []).map((r) => ({ code: r.code, state: r.state, cmd: String(r.cmd).slice(0, 80), hasHot: !!r.hot })),
		}));
		process.exit(1);
	}
	runs.push({
		name,
		ms: entry.ms,
		code: entry.code,
		out: String(entry.out ?? "").slice(0, 200),
		insns: entry.insns ?? entry.kwemu?.icount,
		coverage: coverageOf(entry.hot),
		hot: entry.hot,
		bootMs: j.bootMs,
	});
	console.error(name, "ms", entry.ms, "code", entry.code, "insns", entry.insns ?? entry.kwemu?.icount, "pages", entry.hot.npage, "bodies", entry.hot.nbody);
}

const pages99 = union99(runs);
const bodies = {};
const dir = join(OUT, "jq-aot-corpus");
mkdirSync(dir, { recursive: true });
for (const p of pages99) {
	let b64 = null;
	for (const r of runs) {
		if (r.hot.bodies?.[p.hash]) { b64 = r.hot.bodies[p.hash]; break; }
	}
	if (!b64) {
		console.error("missing body for", p.hash);
		continue;
	}
	bodies[p.hash] = true;
	writeFileSync(join(dir, `${p.hash}.page`), Buffer.from(b64, "base64"));
}

const blocks = [];
for (const r of runs) {
	for (const row of r.hot.blks ?? []) {
		const hash = row[2];
		if (!bodies[hash]) continue;
		blocks.push({
			source: r.name,
			hash,
			pc: row[1],
			off: row[1] & 0xfff,
			insns: row[3],
			entries: row[4],
			ninsn: row[5],
		});
	}
}
// merge by (hash, off)
const merged = new Map();
for (const b of blocks) {
	const k = `${b.hash}:${b.off}`;
	const prev = merged.get(k);
	if (!prev) merged.set(k, { ...b, sources: [b.source] });
	else {
		prev.insns += b.insns;
		prev.entries += b.entries;
		if (!prev.sources.includes(b.source)) prev.sources.push(b.source);
		if (prev.pc !== b.pc) prev.pc_conflict = [prev.pc, b.pc];
	}
}
const blockList = [...merged.values()].sort((a, b) => b.insns - a.insns);

const catalog = {
	label: "local",
	aslr: 0,
	recorded_at: new Date().toISOString(),
	pages: pages99.map((p) => ({ ...p, file: `${p.hash}.page` })),
	blocks: blockList,
	n_pages: pages99.length,
	n_blocks: blockList.length,
	page_bytes: pages99.length * 4096,
	runs: runs.map((r) => ({
		name: r.name, ms: r.ms, code: r.code, out: r.out, insns: r.insns, coverage: r.coverage, bootMs: r.bootMs,
	})),
};
writeJson(join(dir, "catalog.json"), catalog);
writeJson(join(OUT, "jq-hot-bodies-summary.json"), {
	...catalog,
	// keep the huge hot dumps out of the summary
});
console.log(JSON.stringify({
	n_pages: catalog.n_pages,
	n_blocks: catalog.n_blocks,
	page_bytes: catalog.page_bytes,
	pc_conflicts: blockList.filter((b) => b.pc_conflict).length,
	runs: catalog.runs,
	top_blocks: blockList.slice(0, 8).map((b) => ({ hash: b.hash, off: "0x" + b.off.toString(16), pc: "0x" + b.pc.toString(16), ninsn: b.ninsn, insns: b.insns })),
}, null, 2));
