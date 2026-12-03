// SPDX-License-Identifier: MIT
// unkernel-aot2 (account ivar-individual-account): wasm-native processes (NATIVE_EXEC, kwnative kernel + kwlibc tools),
// by-ref R2 wasm modules through WasmHost and the Worker Loader (WASM_EXEC), and the AOT bench host (AotHost).
import { bindings, exports, type CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "unkernel-aot2",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.ts",
		assets: {},
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		limits: { cpuMs: 300000 },
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			VM: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			GOLDEN: bindings.r2({ name: "unkernel-aot2-golden" }),
			VERSION: bindings.versionMetadata(),
			LOADER: bindings.workerLoader(),
			WASM_EXEC: bindings.text("1"),
			NATIVE_EXEC: bindings.text("1"),
		},
	},
} satisfies CloudflareConfig;
