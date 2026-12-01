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
			// Static git mirrors (src/mirror.ts): cached; the default entrypoint stays uncached. Inert unless MIRROR=1.
			default: exports.worker({ cache: { enabled: false } }),
			GitMirror: exports.worker({ cache: { enabled: true } }),
			VM: exports.durableObject({ storage: "sqlite" }),
			CI: exports.durableObject({ storage: "sqlite" }),
			Platform: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [
			triggers.scheduled({ schedule: "*/5 * * * *" }),
			// Local-only raw TCP listeners → Worker connect() handler (not Spectrum).
			// 16379 = redis96, 16380 = redis97 (see REDIS_PORTS).
			triggers.connect({ protocol: "tcp", port: 16379, address: "127.0.0.1" }),
			triggers.connect({ protocol: "tcp", port: 16380, address: "127.0.0.1" }),
		],
		env: {
			LOADER: bindings.workerLoader(),
			GOLDEN: bindings.r2({ name: "unkernel-golden" }),
			VERSION: bindings.versionMetadata(),
			// Workers AI (LLM_UPSTREAM=binding) is not bound here on purpose: an AI binding makes every `cf dev` open a
			// remote session, which needs an interactive login, so an unattended e2e.sh would break. e2e.sh --llmgw-ai uses
			// a fake binding: the recorded fake (llm-fake.ts); for the real model add `AI: bindings.ai()` to a copy of this file.
			VM_PREFIX: bindings.text("dev"),
			POOL_PREFIX: bindings.text("pl"),
			MAX_CONCURRENT_RUNS: bindings.text("2"),
			MAX_SHARDS: bindings.text("32"),
			WATCH: bindings.text(JSON.stringify([])),
			REDIS_VM: bindings.text("redis96"),
			REDIS_PORTS: bindings.text("16379:redis96,16380:redis97"),
		},
	},
} satisfies CloudflareConfig;
