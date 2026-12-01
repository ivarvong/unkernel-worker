// Install compilers/jq on a persistent guest VM and upload hillclimb/workloads.
// One long /run: apk, then chunked base64 of the tarball, then extract + smoke.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run, brief, writeJson, OUT, ROOT } from "./lib.mjs";

const VM = process.env.HC_VM ?? "hc1";
const tgz = process.env.HC_TGZ ?? "/tmp/hillclimb-workloads.tgz";
const raw = readFileSync(tgz);
const b64 = raw.toString("base64");
const CHUNK = 36_000; // under kwtty 64 KiB OPEN-frame cap, with cmd wrapper
const chunks = [];
for (let i = 0; i < b64.length; i += CHUNK) chunks.push(b64.slice(i, i + CHUNK));

const cmds = [
	"uname -a && cat /etc/alpine-release && cat /etc/apk/repositories",
	"grep -q '/community$' /etc/apk/repositories || echo https://dl-cdn.alpinelinux.org/alpine/v3.24/community | sudo tee -a /etc/apk/repositories",
	"sudo apk update 2>&1 | tail -10",
	"sudo apk add --no-cache gcc musl-dev jq 2>&1",
	"sudo apk add --no-cache coreutils gawk sed 2>&1",
	"sudo apk add --no-cache tcc 2>&1 || sudo apk add --no-cache tinycc 2>&1 || echo 'NO_TCC'",
	"echo TOOLS; command -v tcc || command -v tinycc || echo no-tcc; command -v gcc; gcc --version | head -1; jq --version; command -v gawk && gawk --version | head -1; sed --version 2>&1 | head -1; command -v sha256sum",
	"sudo mkdir -p /data/hillclimb /tmp/hc-chunks && sudo chown -R $(id -u):$(id -g) /data/hillclimb /tmp/hc-chunks && rm -rf /tmp/hc-chunks/* /data/hillclimb/workloads.tgz",
];
chunks.forEach((c, i) => {
	const n = String(i).padStart(4, "0");
	cmds.push(`printf '%s' '${c}' > /tmp/hc-chunks/${n}`);
});
cmds.push(
	`cat /tmp/hc-chunks/* | base64 -d > /data/hillclimb/workloads.tgz && ls -l /data/hillclimb/workloads.tgz`,
	`tar xzf /data/hillclimb/workloads.tgz -C /data/hillclimb && rm -rf /tmp/hc-chunks && ls /data/hillclimb && wc -c /data/hillclimb/hello.c /data/hillclimb/access.log /data/hillclimb/payload-1mb.json`,
	`cd /data/hillclimb && sha256sum -c - <<'SUM'\n${expectedSums()}\nSUM`,
	"cd /tmp && if command -v tcc >/dev/null; then tcc -O0 -o /tmp/hello /data/hillclimb/hello.c && /tmp/hello; else gcc -O0 -o /tmp/hello /data/hillclimb/hello.c && /tmp/hello; fi",
);

function expectedSums() {
	const man = JSON.parse(readFileSync(join(ROOT, "workloads/manifest.json"), "utf8"));
	const want = ["hello.c", "access.log", "count.awk", "payload-1kb.json", "payload-1mb.json", "multifile/main.c"];
	return want.map((f) => `${man.files[f].sha256}  ${f}`).join("\n");
}

console.log(`uploading ${raw.length} B tarball as ${chunks.length} chunks + apk on vm=${VM}`);
const j = await run(VM, cmds, { memoryMiB: 96, swap: 0, timeoutSec: 900, outMax: 20000 }, { timeoutMs: 950_000 });
writeJson(join(OUT, "setup-guest.json"), { brief: brief(j), rawDisk: j.disk, telemetry: j.telemetry, error: j.error });
console.log(JSON.stringify(brief(j), null, 2));
if (!j.done) {
	console.error("setup failed");
	process.exit(1);
}
const last = (j.results ?? []);
const needed = last.filter((r) => /apk add --no-cache gcc|tar xzf|sha256sum -c|gcc -O0 -o \/tmp\/hello|tcc -O0 -o \/tmp\/hello/.test(r.cmd));
const bad = needed.filter((r) => r.code !== 0);
if (bad.length) {
	console.error(`required commands failed: ${bad.map((r) => `${r.cmd.slice(0, 80)} code=${r.code}`).join("; ")}`);
	process.exit(1);
}
const tools = last.find((r) => String(r.out||"").includes("TOOLS") || String(r.cmd||"").startsWith("echo TOOLS"));
console.log("tools:", tools?.out);
if (!/gcc/.test(tools?.out ?? "") && !last.some((r) => /gcc \(/.test(r.out||""))) {
	console.error("gcc not installed");
	process.exit(1);
}
console.log("setup ok");
