#!/usr/bin/env node
// bundle-native-kernel.mjs VMLINUX32 [OUT]: a kernel bundle from a kernel built in unkernel (vendor/build/kernel/
// vmlinux32.wasm) and the base initramfs, command line and data disk template of the bundle that is already at
// src/unkernel.wasm (the pin, ./fetch-kernel.sh). For trying a kernel change without `kernel/build.sh base`, whose
// downloads a box may not reach. OUT defaults to src/unkernel.wasm (keep a copy of the pin first).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const [vmlinux, out = join(root, "src/unkernel.wasm")] = process.argv.slice(2);
if (!vmlinux) { console.error("usage: bundle-native-kernel.mjs VMLINUX32 [OUT]"); process.exit(2); }
const pin = new WebAssembly.Module(readFileSync(join(root, "src/unkernel.wasm")));
const sec = (n) => { const s = WebAssembly.Module.customSections(pin, n)[0]; if (!s) throw new Error(`src/unkernel.wasm has no ${n} section`); return Buffer.from(s); };
const tmp = mkdtempSync(join(tmpdir(), "kwbundle-"));
writeFileSync(join(tmp, "initrd.cpio.gz"), sec("unkernel.initrd"));
writeFileSync(join(tmp, "datadisk.gz"), sec("unkernel.datadisk"));
execFileSync(process.execPath, [join(root, "unkernel/kernel/tools/bundle.mjs"), vmlinux, join(tmp, "initrd.cpio.gz"), "-o", out, "--cmdline", sec("unkernel.cmdline").toString(), "--datadisk", join(tmp, "datadisk.gz")], { stdio: "inherit" });
