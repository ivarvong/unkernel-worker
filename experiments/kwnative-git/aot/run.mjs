// run.mjs MODULE.wasm ELF [args...]: node runner for src/aot/aotrun.js.txt (the host the Worker's Loader isolate runs)
import fs from "node:fs";
const src = fs.readFileSync(new URL("../../../src/aot/aotrun.js.txt", import.meta.url), "utf8");
const { runAot } = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
const [w, e, ...args] = process.argv.slice(2);
const t0 = performance.now();
const mod = new WebAssembly.Module(fs.readFileSync(w));
const r = runAot({ mod, elf: new Uint8Array(fs.readFileSync(e)), argv: ["prog", ...args], now: () => performance.now(), write: (s) => process.stdout.write(s) });
console.error(JSON.stringify({ ...r, wallMs: Math.round(performance.now() - t0), rssMB: Math.round(process.memoryUsage().rss / 1048576) }));
