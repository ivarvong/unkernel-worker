// SPDX-License-Identifier: MIT
// The wasm programs this Worker is bundled with for wasm-native processes (src/native-wasi.ts): workerd compiles
// no wasm at run time, so a program runs in the kernel's isolate only if it was part of the Worker's own load.
// tools/wasmexec/tools/native-bundle.mjs copies each tool here with a custom section "kwsha": the sha256 of the
// file as the guest has it, which is how the launcher knows the guest's file is this module. fetch-kernel.sh puts
// empty modules in their place so the Worker always bundles; an empty module has no section and is skipped.
// A fixed list for now (the suite's tools); a per-image manifest loaded with the isolate is the general form.
import type { NativeOptions } from "../unkernel/js/core/native.ts";
import gawk from "./native/gawk.wasm";
import jq from "./native/jq.wasm";
import sed from "./native/sed.wasm";
import tar from "./native/tar.wasm";
import tcc from "./native/tcc.wasm";
import { kwrunNative } from "./native-wasi.ts";

let tools: Map<string, WebAssembly.Module> | undefined;
function bundled(): Map<string, WebAssembly.Module> {
	if (tools) return tools;
	tools = new Map();
	for (const m of [gawk, jq, sed, tar, tcc]) {
		const s = WebAssembly.Module.customSections(m, "kwsha")[0];
		if (s) tools.set(Array.from(new Uint8Array(s), (x) => x.toString(16).padStart(2, "0")).join(""), m);
	}
	return tools;
}

/** createKernel's `native` option: on when the NATIVE_EXEC var is "1" and at least one tool is bundled. */
export function nativeExec(env: unknown): { native?: NativeOptions } {
	if ((env as { NATIVE_EXEC?: string } | undefined)?.NATIVE_EXEC !== "1" || !bundled().size) return {};
	return { native: { modules: [kwrunNative(bundled())] } };
}
