// SPDX-License-Identifier: MIT
// Local cf dev only, never deployed. State stays in this directory when started from here.
import { bindings, exports, triggers, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-fastapi-dev",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "../src/dev-entry.ts",
		assets: {},
		limits: { cpuMs: 300000 },
		// Workers Caching (request collapsing for PublicFastApi). Off on the default entrypoint
		// so Redis, admin and uncacheable routes always run. See docs/fastapi/README.md.
		cache: { enabled: true },
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			PublicFastApi: exports.worker({ cache: { enabled: true } }),
			VM: exports.durableObject({ storage: "sqlite" }),
			CI: exports.durableObject({ storage: "sqlite" }),
			Platform: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
		env: {
			GOLDEN: bindings.r2({ name: "unkernel-fastapi-golden" }),
			VERSION: bindings.versionMetadata(),
			// Per-IP limits for the public FastAPI routes (PUBLIC_HTTP in src/index.ts).
			PUBLIC_RL: bindings.rateLimit({ namespace: "7349", simple: { limit: 60, period: 10 } }),
			PUBLIC_POST_RL: bindings.rateLimit({ namespace: "7350", simple: { limit: 10, period: 10 } }),
			VM_PREFIX: bindings.text("dev"),
			POOL_PREFIX: bindings.text("pl"),
			MAX_CONCURRENT_RUNS: bindings.text("2"),
			MAX_SHARDS: bindings.text("32"),
			WATCH: bindings.text(JSON.stringify([])),
			KPROF_LOCAL: bindings.text("1"),
			KOTEL_LOCAL: bindings.text("1"),
			KPROF_PERIOD: bindings.text("100000"),
		},
	},
} satisfies CloudflareConfig;
