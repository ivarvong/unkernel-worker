// SPDX-License-Identifier: MIT
// Deploy config for unkernel-mpl (mpl CI on knode, tools/ci-knode); built by deploy/unkernel-mpl.sh.
// unkernel on Cloudflare Workers: the kernel runs in a Durable Object, the terminal is a WebSocket.
//
// Set your names here: the Worker name (`unkernel`), the R2 bucket (GOLDEN) and the CI Worker's name (`unkernel-ci`,
// ci-worker/cloudflare.config.ts). The account is the one `npx cf auth login` uses. Secrets: README.md, Tokens.
import { bindings, exports, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-mpl",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.ts",
		assets: {},
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		limits: { cpuMs: 300000 },
		// Workers Caching only on JobMemo (GET /memo/<key>) and CheckoutCache (GET /checkout/<tree>/<key>); default never caches.
		cache: { enabled: true },
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			JobMemo: exports.worker({ cache: { enabled: true } }),
			// Batched memo lookups from CIRun (RPC); never cached itself.
			MemoLookup: exports.worker({ cache: { enabled: false } }),
			// Read-only checkout view (GET /checkout/<tree>/<key>, R2 behind Workers Caching): knode's Loader isolate reads it.
			CheckoutCache: exports.worker({ cache: { enabled: true } }),
			// Host-side node_modules trees (GET /deps/<key>, R2 behind Workers Caching): the guest reads them via the gateway.
			DepCache: exports.worker({ cache: { enabled: true } }),
			VM: exports.durableObject({ storage: "sqlite" }),
			// CI server run coordinator (src/ci-server/run.ts): one object per POST /ci/runs.
			CIRun: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// CI golden disks (src/golden.ts), created with `cf r2 buckets create --name unkernel-golden`.
			GOLDEN: bindings.r2({ name: "unkernel-mpl-golden" }),
			// /ci/ is forwarded to the CI orchestrator Worker (ci-worker/cloudflare.config.ts).
			CI_WORKER: bindings.worker({ worker: "unkernel-mpl-ci" }),
			// A job-API job tells its CI run when it ends (job.ts notify -> CI.jobDone), so the CI need not poll it.
			// unkernel-ci's CI class: deploy unkernel-ci first.
			CI_DO: bindings.durableObject({ worker: "unkernel-mpl-ci", exportName: "CI" }),
			// job.ts tells a hop that died across a deploy apart from one that died of its own (env.VERSION.id).
			VERSION: bindings.versionMetadata(),
			// knode (src/knode/host.ts): guest `knode` runs Node.js JS on the host V8 in a Worker Loader isolate.
			LOADER: bindings.workerLoader(),
			KNODE: bindings.text("1"),
			// Wasm-native processes (src/native-wasi.ts, src/native-tools.ts): the kwnative kernel runs the bundled kwlibc tools
			// (python3, git, jq, bsdtar, make, sed, gawk) in this isolate; the CI server's python placement needs it.
			NATIVE_EXEC: bindings.text("1"),
			// Guest egress (net.ts egressPolicy): EGRESS is deliberately not set, which is the strict allowlist
			// (npm, github, codeload, objects.githubusercontent, dl-cdn; ports 80/443; gateway GET/HEAD only).
			// "open" is for trusted operator Workers only, never this one.
		},
	},
} satisfies CloudflareConfig;
