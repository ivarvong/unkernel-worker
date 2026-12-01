// Native (box) baselines for the same fixtures and commands the guest runs.
// Label: local box, not a Worker. Uses system gcc/tcc/jq/awk/sed/tar/gzip.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OUT, WORKLOADS, writeJson, median } from "./lib.mjs";

const repeats = Number(process.env.REPEATS ?? 5);
const which = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim() || null;

function timeCmd(cmd, { cwd, env } = {}) {
	const t0 = process.hrtime.bigint();
	const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 20 << 20 });
	const ms = Number(process.hrtime.bigint() - t0) / 1e6;
	return { ms, code: r.status, out: ((r.stdout || "") + (r.stderr || "")).trim().slice(-2000), cmd };
}

function repeatsOf(cmd, opts) {
	const runs = [];
	for (let i = 0; i < repeats; i++) runs.push(timeCmd(cmd, opts));
	const ok = runs.filter((x) => x.code === 0);
	return {
		cmd,
		repeats,
		ok: ok.length,
		ms: ok.map((x) => +x.ms.toFixed(3)),
		p50: ok.length ? +median(ok.map((x) => x.ms)).toFixed(3) : null,
		mean: ok.length ? +(ok.reduce((a, b) => a + b.ms, 0) / ok.length).toFixed(3) : null,
		min: ok.length ? +Math.min(...ok.map((x) => x.ms)).toFixed(3) : null,
		max: ok.length ? +Math.max(...ok.map((x) => x.ms)).toFixed(3) : null,
		code: runs.map((x) => x.code),
		out: (ok[0] ?? runs[0]).out.slice(-400),
	};
}

const tools = {
	gcc: which("gcc"),
	tcc: which("tcc"),
	jq: which("jq"),
	awk: which("awk"),
	gawk: which("gawk"),
	sed: which("sed"),
	tar: which("tar"),
	gzip: which("gzip"),
	busybox: which("busybox"),
};

const work = join(tmpdir(), "hillclimb-native");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

const results = { label: "local-box-native", at: new Date().toISOString(), host: spawnSync("uname", ["-a"], { encoding: "utf8" }).stdout.trim(), tools, repeats, benches: {} };

if (tools.tcc || tools.gcc) {
	const cc = tools.tcc ? "tcc" : "gcc";
	results.benches.hello_tcc_or_firstcc = repeatsOf(`${cc} -O0 -o hello hello.c && ./hello`, { cwd: WORKLOADS });
}
if (tools.tcc) results.benches.hello_tcc = repeatsOf(`tcc -O0 -o ${work}/hello-tcc hello.c && ${work}/hello-tcc`, { cwd: WORKLOADS });
if (tools.gcc) {
	results.benches.hello_gcc = repeatsOf(`gcc -O0 -o ${work}/hello-gcc hello.c && ${work}/hello-gcc`, { cwd: WORKLOADS });
	const srcs = "main.c " + Array.from({ length: 12 }, (_, i) => `mod${String(i).padStart(2, "0")}.c`).join(" ");
	results.benches.multifile_gcc = repeatsOf(`gcc -O0 -o ${work}/mf ${srcs} && ${work}/mf`, { cwd: join(WORKLOADS, "multifile") });
}
if (tools.tcc) {
	const srcs = "main.c " + Array.from({ length: 12 }, (_, i) => `mod${String(i).padStart(2, "0")}.c`).join(" ");
	results.benches.multifile_tcc = repeatsOf(`tcc -O0 -o ${work}/mf-tcc ${srcs} && ${work}/mf-tcc`, { cwd: join(WORKLOADS, "multifile") });
}

results.benches.targz = repeatsOf(`rm -rf ${work}/untar ${work}/tree.tar.gz && mkdir -p ${work}/untar && tar czf ${work}/tree.tar.gz tree && tar xzf ${work}/tree.tar.gz -C ${work}/untar && test -d ${work}/untar/tree`, { cwd: WORKLOADS });

// Record mawk and gawk separately. A single "awk" fallback hid a 2× native
// baseline gap (mawk 23 ms vs gawk 50 ms on this 2.1 MiB log) and made the
// guest (which uses gawk once it is installed, plus busybox sed unless GNU
// sed is apk-added) look ~470× slower than it is.
const pipeline = (awk) => `${awk} -f count.awk access.log | wc -l >/tmp/hc-awk.out && sed -f fix.sed access.log | ${awk} -f count.awk | wc -l >>/tmp/hc-awk.out && cat /tmp/hc-awk.out`;
if (tools.gawk) results.benches.shell_gawk_sed = repeatsOf(pipeline(tools.gawk), { cwd: WORKLOADS });
if (tools.awk && tools.awk !== tools.gawk) results.benches.shell_awk_sed = repeatsOf(pipeline(tools.awk), { cwd: WORKLOADS });
else if (tools.gawk) results.benches.shell_awk_sed = { ...results.benches.shell_gawk_sed };
else if (tools.awk) results.benches.shell_awk_sed = repeatsOf(pipeline(tools.awk), { cwd: WORKLOADS });

if (tools.jq) {
	for (const name of ["1kb", "100kb", "1mb"]) {
		results.benches[`jq_ident_${name}`] = repeatsOf(`jq . payload-${name}.json >/dev/null`, { cwd: WORKLOADS });
		results.benches[`jq_filter_${name}`] = repeatsOf(`jq '[.items[] | select(.ok == true)] | length' payload-${name}.json`, { cwd: WORKLOADS });
	}
}

writeJson(join(OUT, "native.json"), results);
for (const [k, v] of Object.entries(results.benches)) {
	console.log(`${k}\tp50=${v.p50}ms\tmin=${v.min}\tmax=${v.max}\tok=${v.ok}/${v.repeats}`);
}
console.log(`wrote ${join(OUT, "native.json")}`);
