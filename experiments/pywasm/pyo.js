import asm from "./f/asm.bin"; import stdlib from "./f/stdlib.bin"; import pyodideJs from "./f/pyodide.txt"; import asmJs from "./f/asm.txt"; import lock from "./f/lock.txt"; import snap from "./f/snap.bin";
// loaded isolate main: everything at top level (startup), where wasm compile and eval are allowed
const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
import asmMod from "./pyodide.asm.wasm"; import stdlib from "./stdlib.zip"; import lock from "./lock.json.txt"; import snap from "./snap.bin";
const t0 = Date.now(); const log = []; try { delete globalThis.process; } catch {} if (globalThis.process) globalThis.process = undefined; globalThis.location = new URL("file:///bundle/");
const files = { "pyodide.asm.wasm": new Uint8Array([0,97,115,109,1,0,0,0]), "python_stdlib.zip": new Uint8Array(stdlib), "pyodide-lock.json": new TextEncoder().encode(lock) };
globalThis.fetch = async (u) => { const k = String(u).split("/").pop(); log.push("fetch " + k); if (!(k in files)) return new Response("nf", { status: 404 }); return new Response(files[k]); };
const origInst = WebAssembly.instantiate;
WebAssembly.instantiate = async (b, imp) => { if (b instanceof WebAssembly.Module) return origInst(b, imp); if (b.byteLength === 8) { log.push("asm.wasm -> declared module"); const instance = await origInst(asmMod, imp); return { instance, module: asmMod }; } log.push("instantiate bytes " + b.byteLength); return origInst(b, imp); };
WebAssembly.instantiateStreaming = async (r, imp) => { log.push("instantiateStreaming -> declared module"); const instance = await origInst(asmMod, imp); return { instance, module: asmMod }; };
let py = null, err = null, initMs = 0;
async function init() { const t0 = Date.now(); try { const { loadPyodide } = await import("./pyodide.mjs"); py = await loadPyodide({ indexURL: "file:///bundle/", lockFileContents: lock, ...(globalThis.MK ? { _makeSnapshot: true } : {}), ...(globalThis.SNAP ? { _loadSnapshot: new Uint8Array(snap) } : {}) }); } catch (e) { err = String(e && e.stack || e).slice(0, 600); } initMs = Date.now() - t0; }
export default class extends WorkerEntrypoint { async mk() { await init(); if (!py) return err; py.runPython("import json, re, decimal, datetime, asyncio, http.client, sqlite3, zlib"); return py.makeMemorySnapshot(); }
  async run(code) { const first = !py && !err; if (first) await init(); if (!py) return { err, log, initMs };
  let out = ""; py.setStdout({ batched: (x) => { out += x + "\\n"; } }); let e2 = null; try { py.runPython(code); } catch (e) { e2 = String(e).slice(-400); } return { out: out.slice(0, 600), e2, log, initMs, first, memBytes: py._module.HEAPU8.length }; } }`;
export default { async fetch(req, env) {
  const u = new URL(req.url); if (u.pathname === "/mk") { const w = env.LOADER.get("pyo-mk-" + Date.now(), async () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: [], mainModule: "main.js", modules: { "main.js": "globalThis.MK = 1;\n" + MAIN, "pyodide.mjs": { js: pyodideJs }, "pyodide.asm.mjs": { js: asmJs }, "pyodide.asm.wasm": { wasm: asm }, "stdlib.zip": { data: stdlib }, "lock.json.txt": { text: lock }, "snap.bin": { data: new ArrayBuffer(8) } }, globalOutbound: null })); const b = await w.getEntrypoint().mk(); return new Response(b); }
  const useSnap = u.searchParams.has("snap"), code = u.searchParams.get("code") ?? "import sys, zlib, sqlite3; print(sys.version, zlib.ZLIB_VERSION, sqlite3.sqlite_version)";
  const t = Date.now();
  const w = env.LOADER.get("pyo-" + (useSnap ? "s" : "c") + "-" + (u.searchParams.get("id") ?? Date.now()), async () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: [], mainModule: "main.js",
    modules: { "main.js": (useSnap ? "globalThis.SNAP = 1;\n" : "") + MAIN, "pyodide.mjs": { js: pyodideJs }, "pyodide.asm.mjs": { js: asmJs }, "pyodide.asm.wasm": { wasm: asm }, "stdlib.zip": { data: stdlib }, "lock.json.txt": { text: lock }, "snap.bin": { data: useSnap ? snap : new ArrayBuffer(8) } }, globalOutbound: null }));
  let r; try { r = await w.getEntrypoint().run(code); } catch (e) { r = { loaderErr: String(e).slice(0, 600) }; }
  return Response.json({ ms: Date.now() - t, ...r });
} };
