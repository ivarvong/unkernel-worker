// Local-only same-tree A/B: jq 1 MB ident + filter, AOT on vs off, ASLR off.
// 3 repeats each, identities must match.
import { run, writeJson, OUT } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const REPEATS = Number(process.env.AOT_REPEATS ?? 3);
const PATH = "export PATH=/usr/sbin:/usr/bin:/sbin:/bin";
const aslr = `${PATH}; sudo -n sysctl -w kernel.randomize_va_space=0 >/dev/null`;
const ident = `${aslr} && jq . /data/hillclimb/payload-1mb.json | sha256sum`;
const filter = `${aslr} && jq '[.items[] | select(.ok == true)] | length' /data/hillclimb/payload-1mb.json`;
const benches = [
	{ name: "jq_ident_1mb", cmd: ident },
	{ name: "jq_filter_1mb", cmd: filter },
];

async function once(cmds, extra, tries = 5) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			const j = await run(VM, cmds, { timeoutSec: 180, outMax: 4000, ...extra });
			if (j.failed || j.error) {
				const msg = String(j.error ?? JSON.stringify(j.failed ?? j.results?.slice(-1)));
				if (/erofs|ext4 image|selftest|BootError|fetch/i.test(msg) && i + 1 < tries) {
					console.error("retry", msg.slice(0, 200));
					await new Promise((r) => setTimeout(r, 2000));
					continue;
				}
			}
			return j;
		} catch (e) {
			last = e;
			const msg = String(e.body ?? e.message ?? e);
			if (/erofs|ext4 image|selftest|BootError|fetch/i.test(msg) && i + 1 < tries) {
				console.error("retry", msg.slice(0, 200));
				await new Promise((r) => setTimeout(r, 2000));
				continue;
			}
			throw e;
		}
	}
	throw last;
}

function entryOf(j, cmd) {
	return (j.results ?? []).find((r) => r.cmd === cmd) ?? (j.results ?? [])[0];
}

function med(xs) {
	const a = [...xs].sort((x, y) => x - y);
	const n = a.length;
	return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
}

const results = { label: "local", repeats: REPEATS, sides: {} };

// Warm one boot so later repeats are not dominated by isolate compile.
console.error("warmup...");
const warm = await once(["true"], { aot: false });
console.error("warmup bootMs", warm.bootMs, "error", warm.error ?? warm.failed ?? null);

for (const aot of [false, true]) {
	const side = aot ? "aot" : "interp";
	results.sides[side] = { aot, benches: {}, bootMs: [] };
	for (let i = 0; i < REPEATS; i++) {
		const aslrCmd = `${PATH}; sudo -n sysctl -w kernel.randomize_va_space=0; cat /proc/sys/kernel/randomize_va_space`;
		const cmds = [aslrCmd, ...benches.map((b) => b.cmd)];
		console.error(side, "repeat", i + 1);
		const j = await once(cmds, { aot });
		const aslrEntry = entryOf(j, aslrCmd);
		console.error("  aslr", "code", aslrEntry?.code, "out", String(aslrEntry?.out??"").trim().slice(0, 80));
		if (String(aslrEntry?.out??"").indexOf("\n0") < 0 && String(aslrEntry?.out??"").trim() !== "0" && !/randomize_va_space = 0/.test(String(aslrEntry?.out??""))) {
			console.error("  WARN aslr may not be off");
		}
		results.sides[side].bootMs.push(j.bootMs);
		results.sides[side].aotHost = j.aotHost ?? results.sides[side].aotHost;
		for (const b of benches) {
			const e = entryOf(j, b.cmd);
			const rec = {
				ms: e?.ms, code: e?.code, out: String(e?.out ?? "").trim(),
				insns: e?.insns ?? e?.kwemu?.icount ?? null,
				mips: e?.mips ?? null,
				aot: e?.aot ?? null,
			};
			(results.sides[side].benches[b.name] ??= []).push(rec);
			const ipe = rec.aot?.hits ? rec.aot.insns / rec.aot.hits : null;
			const hbr = rec.aot?.hits ? rec.aot.handbacks / rec.aot.hits : null;
			console.error(" ", b.name, "ms", rec.ms, "code", rec.code, "out", rec.out.slice(0, 80), "aotHits", rec.aot?.hits, "aotInsns", rec.aot?.insns, "insns/enter", ipe && +ipe.toFixed(2), "hbRate", hbr && +hbr.toFixed(4));
		}
	}
}

const table = {};
let ok = true;
const reasons = [];
for (const b of benches) {
	const A = results.sides.interp.benches[b.name];
	const B = results.sides.aot.benches[b.name];
	const aMs = A.map((r) => r.ms), bMs = B.map((r) => r.ms);
	const aOut = A.map((r) => r.out), bOut = B.map((r) => r.out);
	const identMatch = [...new Set([...aOut, ...bOut])].length === 1 && A.every((r) => r.code === 0) && B.every((r) => r.code === 0);
	if (!identMatch) { ok = false; reasons.push(`${b.name} identity/code mismatch: interp=${JSON.stringify(aOut)} aot=${JSON.stringify(bOut)}`); }
	const am = med(aMs), bm = med(bMs);
	const speedup = bm ? +(am / bm).toFixed(3) : null;
	const aotMed = B[Math.floor(B.length / 2)]?.aot;
	const insns = B.map((r) => r.insns).filter((x) => x != null);
	const aotInsns = B.map((r) => r.aot?.insns).filter((x) => x != null);
	table[b.name] = {
		interp_ms: aMs, aot_ms: bMs,
		interp_med: am, aot_med: bm, speedup,
		identity_ok: identMatch, identity: aOut[0],
		aot_stats_med: aotMed,
		hit_rate: aotMed && (aotMed.hits + aotMed.misses) ? +(aotMed.hits / (aotMed.hits + aotMed.misses)).toFixed(4) : null,
		aot_insn_frac: aotMed && B[0]?.insns ? +(aotMed.insns / B[0].insns).toFixed(4) : null,
		insns_per_enter: aotMed && aotMed.hits ? +(aotMed.insns / aotMed.hits).toFixed(2) : null,
		handback_rate: aotMed && aotMed.hits ? +(aotMed.handbacks / aotMed.hits).toFixed(4) : null,
		hops: results.sides.aot.aotHost?.hops ?? null,
		enters: aotMed?.hits ?? null,
		insns: { interp: A.map((r) => r.insns), aot: insns },
	};
}
results.table = table;
results.ok = ok;
results.reasons = reasons;
results.bootMs = {
	interp: results.sides.interp.bootMs,
	aot: results.sides.aot.bootMs,
	interp_med: med(results.sides.interp.bootMs),
	aot_med: med(results.sides.aot.bootMs),
};
writeJson(`${OUT}/jq-aot-ab.json`, results);
console.log(JSON.stringify({ ok, table, bootMs: results.bootMs, aotHost: results.sides.aot.aotHost, reasons }, null, 2));
