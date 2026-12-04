// SPDX-License-Identifier: MIT
// repack64 distributed repacker on Workers + R2 (experiments/repack64/worker). Deploys as `unkernel-repack` on
// ivar-individual-account. Workers Caching is on only for the PackBlocks entrypoint (immutable source-pack blocks);
// the default entrypoint is uncached. VM is a stub kept so the previous unkernel-repack DO data is not deleted.
import { bindings, exports, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-repack",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.js",
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		limits: { cpuMs: 300000, subrequests: 200000 },
		cache: { enabled: true },
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			PackBlocks: exports.worker({ cache: { enabled: true } }),
			VM: exports.durableObject({ storage: "sqlite" }),
			BucketShard: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			R: bindings.r2({ name: "unkernel-repack-golden" }),
		},
	},
} satisfies CloudflareConfig;
