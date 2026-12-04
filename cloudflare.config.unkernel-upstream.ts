// SPDX-License-Identifier: MIT
// unkernel on Cloudflare Workers: the kernel runs in a Durable Object, the terminal is a WebSocket.
//
// Set your names here: the Worker name (`unkernel`), the R2 bucket (GOLDEN) and the CI Worker's name (`unkernel-ci`,
// ci-worker/cloudflare.config.ts). The account is the one `npx cf auth login` uses. Secrets: README.md, Tokens.
import { bindings, exports, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.ts",
		assets: {},
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		limits: { cpuMs: 300000 },
		exports: {
			VM: exports.durableObject({ storage: "sqlite" }),
			// Range images (src/range.ts): the only entrypoint with Workers Cache on; its fetch() responses are immutable blocks.
			ImageRange: exports.worker({ cache: { enabled: true } }),
			// CI server (src/ci-server, POST /ci/runs). Workers Cache is on for these read-only, content-addressed entrypoints:
			// JobMemo (GET /memo/<key>), CheckoutCache (GET /checkout/<tree>/<key>, knode's Loader isolate reads it) and
			// DepCache (GET /deps/<key>, host-materialized node_modules trees the guest reads through the gateway).
			JobMemo: exports.worker({ cache: { enabled: true } }),
			CheckoutCache: exports.worker({ cache: { enabled: true } }),
			DepCache: exports.worker({ cache: { enabled: true } }),
			// One run coordinator per POST /ci/runs (src/ci-server/run.ts).
			CIRun: exports.durableObject({ storage: "sqlite" }),
		},
		// Workers Cache off for every other entrypoint; entries survive deploys (the key is content-addressed).
		cache: { enabled: false, crossVersionCache: true },
		env: {
			// CI golden disks (src/golden.ts), created with `cf r2 buckets create --name unkernel-golden`.
			GOLDEN: bindings.r2({ name: "unkernel-golden" }),
			// /ci/ is forwarded to the CI orchestrator Worker (ci-worker/cloudflare.config.ts).
			CI_WORKER: bindings.worker({ worker: "unkernel-ci" }),
			// A job-API job tells its CI run when it ends (job.ts notify -> CI.jobDone), so the CI need not poll it.
			// unkernel-ci's CI class: deploy unkernel-ci first.
			CI_DO: bindings.durableObject({ worker: "unkernel-ci", exportName: "CI" }),
			// job.ts tells a hop that died across a deploy apart from one that died of its own (env.VERSION.id).
			VERSION: bindings.versionMetadata(),
			// knode (src/knode/host.ts): guest `knode` runs Node.js JS on the host V8 in a Worker Loader isolate. Off unless
			// KNODE is "1" and LOADER is bound.
			LOADER: bindings.workerLoader(),
			KNODE: bindings.text("1"),
			// Guest egress (net.ts egressPolicy): EGRESS is deliberately not set, which is the strict allowlist
			// (npm, github, codeload, objects.githubusercontent, dl-cdn; ports 80/443; gateway GET/HEAD only).
			// "open" is for trusted operator Workers only, never this one.
			// Workers AI, for the LLM gateway's binding mode (net.ts, llm-ai.ts). Unused, and free, unless the vars
			// LLM_GATEWAY="1" and LLM_UPSTREAM="binding" are set too; LLM_TOKEN_BUDGET (per VM), LLM_MAX_TOKENS and
			// LLM_REASONING_MAX cap the spend (README.md, LLM gateway).
			AI: bindings.ai(),
		},
	},
} satisfies CloudflareConfig;
