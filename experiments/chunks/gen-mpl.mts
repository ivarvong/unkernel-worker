// node gen-mpl.mts <out.json>: mpl's 125 jobs at 8befb5c from the integrator's inline config (integ-ev/full-run-body.json),
// each as the guest command ci.ts would run (composeCmd + #wrap), so the sweep harness can run them on /run/ and /job/.
import { generateJobs, composeCmd } from "../chunks/cf-worker/src/platform/config.ts";
import { GitHub } from "../chunks/cf-worker/src/platform/github.ts";
import { readFileSync, writeFileSync } from "node:fs";
const body = JSON.parse(readFileSync("../integ-ev/full-run-body.json", "utf8"));
const repo = body.repo, sha = body.sha, cfg = body.config, wd = "/data/w/mpl";
const gh = new GitHub({});
const view = { files: () => gh.files(repo, sha), read: (p: string) => gh.raw(repo, sha, p) };
const jobs = await generateJobs(cfg, view);
const out = jobs.map((j) => {
	const inner = composeCmd(j, { sha, workdir: wd, filter: cfg.cache.filter, setup: cfg.setup ?? [], artifacts: cfg.artifacts });
	// ci.ts #wrap (fullLogs off: the tail only)
	const cmd = `cd ${wd} && rm -f .git/index.lock && (${inner}) > /tmp/ci.out 2>&1; rc=$?; tail -c 3000 /tmp/ci.out; exit $rc`;
	return { name: j.name, mode: j.mode ?? "run", memoryMiB: j.memoryMiB, timeoutSec: j.timeoutSec ?? 420, weight: j.weight, maxHops: j.maxHops, swap: j.swap, cmd };
});
writeFileSync(process.argv[2]!, JSON.stringify(out, null, 1));
console.log(out.length, "jobs;", out.filter((j) => j.mode === "job").length, "job-api");
