// SPDX-License-Identifier: MIT
// Production config for the Redis-as-a-service PoC ONLY.
// Worker name, DO namespaces, and R2 bucket are all new and distinct from
// unkernel / unkernel-ci / unkernel-golden / ply / feathers3-fleet / ephem / nd / lantern.
import { bindings, exports, triggers, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-redis-poc",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.ts",
		assets: {
			// So GET /?code= is handled by the Worker (sets the session cookie) instead of static index.html.
			runWorkerFirst: ["/", "/index.html"],
		},
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		limits: { cpuMs: 300000 },
		// Workers Caching (request collapsing for PublicFastApi). Off on the default entrypoint
		// so Redis, admin and uncacheable routes always run. See docs/fastapi/README.md.
		cache: { enabled: true },
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			PublicFastApi: exports.worker({ cache: { enabled: true } }),
			VM: exports.durableObject({ storage: "sqlite" }),
		},
		// Public inbound TCP (Spectrum + Worker origin) is attempted separately.
		// This trigger declares the Worker connect() handler; it does not bind 127.0.0.1.
		triggers: [
			triggers.connect({ protocol: "tcp", port: 6379 }),
		],
		env: {
			ASSETS: bindings.assets(),
			GOLDEN: bindings.r2({ name: "unkernel-redis-poc-golden" }),
			VERSION: bindings.versionMetadata(),
			// Per-IP limits for the public FastAPI routes (PUBLIC_HTTP in src/index.ts).
			PUBLIC_RL: bindings.rateLimit({ namespace: "7349", simple: { limit: 60, period: 10 } }),
			PUBLIC_POST_RL: bindings.rateLimit({ namespace: "7350", simple: { limit: 10, period: 10 } }),
			REDIS_VM: bindings.text("redis96"),
			REDIS_PORTS: bindings.text("6379:redis96"),
			REDIS_MAXMEMORY: bindings.text("64mb"),
		},
	},
} satisfies CloudflareConfig;
