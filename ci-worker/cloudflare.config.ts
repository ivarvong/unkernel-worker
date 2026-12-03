// SPDX-License-Identifier: MIT
// The CI orchestrator (src/ci.ts) and the CI platform (src/platform: configs, triggers, registry, UI, logs,
// secrets, GC) as their own Worker, `unkernel-ci`. It is separate from `unkernel` so that CI objects never share
// an isolate with VM objects (a VM's isolate can be reset under it). `unkernel` forwards /ci/ here (service binding)
// and binds this Worker's CI class (CI_DO), so deploy this Worker first.
//
// Set your names here: the Worker names (`unkernel-ci`, and `unkernel` in VM below, must match ../cloudflare.config.ts),
// the R2 bucket (GOLDEN), and the repos in WATCH / BUILTIN_CONFIGS. The account is the one `npx cf auth login` uses.
import { bindings, exports, triggers, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-mpl-ci",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "../src/ci-entry.ts",
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		exports: {
			CI: exports.durableObject({ storage: "sqlite" }),
			// New class (CI platform registry, src/platform/registry.ts): a declarative export is its migration.
			Platform: exports.durableObject({ storage: "sqlite" }),
		},
		// The platform cron: poll the watched branches (git smart HTTP, not the metered REST API), advance runs.
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
		env: {
			VM: bindings.durableObject({ worker: "unkernel-mpl", exportName: "VM" }),
			// Platform logs and artifacts go under logs/ in the golden bucket; golden builds and GC read golden/.
			GOLDEN: bindings.r2({ name: "unkernel-mpl-golden" }),
			// Platform VM ids <VM_PREFIX>-<pool>-<k> and pools <POOL_PREFIX><repo>: apart from the hand-run ci-p-* pools.
			VM_PREFIX: bindings.text("ci"),
			POOL_PREFIX: bindings.text("pl"),
			MAX_CONCURRENT_RUNS: bindings.text("2"),
			MAX_SHARDS: bindings.text("32"),
			// Watched repos, e.g. [{ repo: "<owner>/<name>", branch: "main", autorun: false }]. With autorun off the cron
			// records heads but starts nothing until POST /ci/repos/<owner>/<name> {autorun: true}.
			WATCH: bindings.text(JSON.stringify([])),
			// Repos without a .unkernel-ci.json that use one of src/platform/config.ts's EXAMPLES, e.g. { "<owner>/mpl": "mpl" }.
			BUILTIN_CONFIGS: bindings.text(JSON.stringify({ "ivarvong/mpl": "mpl" })),
			// GC stays a dry run: GC_EXECUTE is deliberately not set (deleting needs GC_EXECUTE=1).
		},
	},
} satisfies CloudflareConfig;
