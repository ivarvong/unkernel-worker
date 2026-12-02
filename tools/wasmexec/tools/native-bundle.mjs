#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// native-bundle.mjs OUT: copy OUT/bin/{gawk,jq,sed,tar,tcc} (tools/build.sh) to src/native/<name>.wasm for
// wasm-native processes (src/native-tools.ts), each with a trailing custom section "kwsha" holding the sha256 of
// the file as built, which is the file the guest execs. Then rebuild or restart the Worker.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const out = process.argv[2];
if (!out) { console.error("usage: native-bundle.mjs OUT"); process.exit(2); }
const dst = join(dirname(fileURLToPath(import.meta.url)), "../../../src/native");
mkdirSync(dst, { recursive: true });
for (const name of ["gawk", "jq", "sed", "tar", "tcc"]) {
	const b = readFileSync(join(out, "bin", name)), sha = createHash("sha256").update(b).digest();
	const nameBytes = Buffer.from("kwsha"), body = Buffer.concat([Buffer.from([nameBytes.length]), nameBytes, sha]);
	writeFileSync(join(dst, `${name}.wasm`), Buffer.concat([b, Buffer.from([0, body.length]), body])); // id 0, size < 128: one LEB byte
	console.log(`${name}.wasm ${b.length} B sha256 ${sha.toString("hex")}`);
}
