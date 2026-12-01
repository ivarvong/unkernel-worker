#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// npm run typecheck: tsc over this repository's sources (tsconfig.json), zero errors allowed.
// src/ imports the engine from the unkernel/ submodule (upstream, browser + Node). tsc follows those imports and checks
// them against the Worker's libs (no DOM), where upstream's DOM-only code cannot typecheck. Upstream checks unkernel/
// with its own tsconfig (DOM libs). So: every error in a file of this repository fails; errors inside unkernel/ are
// counted and printed as one line, never silently, and do not fail.
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, [new URL("../node_modules/typescript/bin/tsc", import.meta.url).pathname, "--noEmit", "-p", "."], { encoding: "utf8" });
const lines = (r.stdout + r.stderr).split("\n").filter((l) => /error TS\d+/.test(l));
const ours = lines.filter((l) => !l.startsWith("unkernel/"));
const upstream = lines.length - ours.length;
for (const l of ours) console.error(l);
console.log(`typecheck: ${ours.length} error(s) in this repository; ${upstream} in the unkernel/ submodule (checked upstream with DOM libs)`);
if (r.status !== 0 && lines.length === 0) { console.error(r.stdout + r.stderr); process.exit(r.status ?? 1); }
process.exit(ours.length ? 1 : 0);
