// SPDX-License-Identifier: MIT
// The wasm programs this Worker is bundled with for wasm-native processes (src/native-wasi.ts): workerd compiles
// no wasm at run time, so a program runs in the kernel's isolate only if it was part of the Worker's own load.
// tools/wasmexec/tools/native-bundle.mjs copies programs into the slots src/native/slotNN.wasm, each with a
// custom section "kwsha": the sha256 of the file as the guest has it, which is how the launcher knows the guest's
// file is this module. fetch-kernel.sh puts empty modules in unused slots so the Worker always bundles; an empty
// module has no section and is skipped. Sixteen fixed slots are a stopgap: the general form is the kernel in an
// isolate that is loaded with its image's modules.
import type { NativeOptions } from "../unkernel/js/core/native.ts";
import s00 from "./native/slot00.wasm";
import s01 from "./native/slot01.wasm";
import s02 from "./native/slot02.wasm";
import s03 from "./native/slot03.wasm";
import s04 from "./native/slot04.wasm";
import s05 from "./native/slot05.wasm";
import s06 from "./native/slot06.wasm";
import s07 from "./native/slot07.wasm";
import s08 from "./native/slot08.wasm";
import s09 from "./native/slot09.wasm";
import s10 from "./native/slot10.wasm";
import s11 from "./native/slot11.wasm";
import s12 from "./native/slot12.wasm";
import s13 from "./native/slot13.wasm";
import s14 from "./native/slot14.wasm";
import s15 from "./native/slot15.wasm";
import { kwrunNative } from "./native-wasi.ts";

let tools: Map<string, WebAssembly.Module> | undefined;
function bundled(): Map<string, WebAssembly.Module> {
	if (tools) return tools;
	tools = new Map();
	for (const m of [s00, s01, s02, s03, s04, s05, s06, s07, s08, s09, s10, s11, s12, s13, s14, s15]) {
		const s = WebAssembly.Module.customSections(m, "kwsha")[0];
		if (s) tools.set(Array.from(new Uint8Array(s), (x) => x.toString(16).padStart(2, "0")).join(""), m);
	}
	return tools;
}

/** createKernel's `native` option: on when the NATIVE_EXEC var is "1" and at least one tool is bundled. */
export function nativeExec(env: unknown): { native?: NativeOptions } {
	if ((env as { NATIVE_EXEC?: string } | undefined)?.NATIVE_EXEC !== "1" || !bundled().size) return {};
	return { native: { modules: [kwrunNative(bundled())], log: (m) => console.log(m), trace: (env as { NATIVE_TRACE?: string }).NATIVE_TRACE === "1" } };
}
