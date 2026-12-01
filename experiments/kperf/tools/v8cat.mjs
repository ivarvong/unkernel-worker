// v8cat.mjs <profile.cpuprofile>: self time of a workerd CPU profile by category: kwemu (the guest CPU: kw_run, into
// which V8 inlines the tier, and kwemu's out-of-line helpers), kernel (every other wasm function), host JS, GC, other.
import { readFileSync } from "node:fs";
const p = JSON.parse(readFileSync(process.argv[2], "utf8"));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const cnt = new Map(); for (const s of p.samples) cnt.set(s, (cnt.get(s) ?? 0) + 1);
const cat = new Map(), fn = new Map(); let tot = 0;
for (const [id, c] of cnt) {
	const f = byId.get(id).callFrame; const name = f.functionName || "(anon)"; const wasm = f.url.startsWith("wasm://");
	let k;
	if (name === "(idle)") k = "idle";
	else if (name === "(garbage collector)") k = "gc";
	else if (name === "(program)") k = "program";
	else if (wasm && (name === "kw_run" || /^\.L(a64|emu|cpu)\./.test(name) || /^kw_/.test(name))) k = "kwemu (user)";
	else if (wasm) k = "kernel";
	else k = "host JS";
	cat.set(k, (cat.get(k) ?? 0) + c); tot += c;
	if (k === "kernel" || k === "host JS") { const key = `${k}: ${name} ${wasm ? "" : f.url.split("/").pop() + ":" + f.lineNumber}`; fn.set(key, (fn.get(key) ?? 0) + c); }
}
const busy = tot - (cat.get("idle") ?? 0);
console.log(`samples ${tot}, busy ${busy}`);
for (const [k, c] of [...cat].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(14)} ${(100 * c / busy).toFixed(2).padStart(6)}% of busy`);
console.log("top kernel / host JS functions:");
for (const [k, c] of [...fn].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${(100 * c / busy).toFixed(2).padStart(6)}% ${k.slice(0, 110)}`);
