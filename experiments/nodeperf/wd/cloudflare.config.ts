// nodeperf throwaway worker: local cf dev only, never deployed.
import { bindings, type CloudflareConfig } from "cf/config";
export default {
	worker: {
		name: "np-wd",
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.mjs",
		env: { LOADER: bindings.workerLoader() },
	},
} satisfies CloudflareConfig;
