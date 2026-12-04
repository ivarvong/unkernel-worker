// SPDX-License-Identifier: MIT
// repack64 distributed repacker on Workers + R2 (experiments/repack64/worker). Workers Caching is on only for the
// PackBlocks entrypoint (immutable source-pack blocks); the default entrypoint is uncached. VM is a stub kept so the
// Durable Object data of a worker that used this name before is not deleted.
// Deploy: R64_WORKER=<worker name> R64_BUCKET=<R2 bucket> npx cf deploy. Both are required (no default), so a deploy
// can never land on a worker or bucket it was not pointed at.
import { bindings, exports, type CloudflareConfig } from "cf/config";

const need = (k: string): string => {
	const v = process.env[k];
	if (!v) throw new Error(`${k} is not set (see the deploy line at the top of cloudflare.config.ts)`);
	return v;
};

export default {
	worker: {
		name: need("R64_WORKER"),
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
			R: bindings.r2({ name: need("R64_BUCKET") }),
		},
	},
} satisfies CloudflareConfig;
