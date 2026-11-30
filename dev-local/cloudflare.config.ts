// SPDX-License-Identifier: MIT
// Local cf dev only, never deployed: VM + CI + Platform in one Worker (src/dev-entry.ts), R2 simulated locally.
// The production split is ../cloudflare.config.ts (unkernel) and ../ci-worker/cloudflare.config.ts (unkernel-ci).
import { bindings, exports, triggers, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-hillclimb-dev",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "../src/dev-entry.ts",
		assets: {},
		limits: { cpuMs: 300000 },
		exports: {
			VM: exports.durableObject({ storage: "sqlite" }),
			CI: exports.durableObject({ storage: "sqlite" }),
			Platform: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
		env: {
			GOLDEN: bindings.r2({ name: "unkernel-golden" }),
			VERSION: bindings.versionMetadata(),
			VM_PREFIX: bindings.text("dev"),
			POOL_PREFIX: bindings.text("pl"),
			MAX_CONCURRENT_RUNS: bindings.text("2"),
			MAX_SHARDS: bindings.text("32"),
			WATCH: bindings.text(JSON.stringify([])),
		},
	},
} satisfies CloudflareConfig;
