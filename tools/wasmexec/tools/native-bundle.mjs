#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// native-bundle.mjs FILE...: copy up to sixteen wasm programs (WASI ones of tools/build.sh, Linux ones built with
// tools/kwlibc) into the slots src/native/slotNN.wasm for wasm-native processes (src/native-tools.ts), each with a
// trailing custom section "kwsha" holding the sha256 of the file as given, which is the file the guest execs.
// Unused slots become empty modules. Then rebuild or restart the Worker.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const files = process.argv.slice(2);
if (!files.length || files.length > 16) { console.error("usage: native-bundle.mjs FILE... (at most 16)"); process.exit(2); }
const dst = join(dirname(fileURLToPath(import.meta.url)), "../../../src/native");
mkdirSync(dst, { recursive: true });
for (let i = 0; i < 16; i++) {
	const slot = join(dst, `slot${String(i).padStart(2, "0")}.wasm`), f = files[i];
	if (!f) { writeFileSync(slot, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])); continue; }
	const b = readFileSync(f), sha = createHash("sha256").update(b).digest();
	const nameBytes = Buffer.from("kwsha"), body = Buffer.concat([Buffer.from([nameBytes.length]), nameBytes, sha]);
	writeFileSync(slot, Buffer.concat([b, Buffer.from([0, body.length]), body])); // id 0, size < 128: one LEB byte
	console.log(`slot${String(i).padStart(2, "0")} ${f} ${b.length} B sha256 ${sha.toString("hex")}`);
}
