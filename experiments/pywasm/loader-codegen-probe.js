const PROBE = `import { WorkerEntrypoint } from "cloudflare:workers";
import declared from "./m.wasm";
const tiny = new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,7,5,1,1,102,0,0,10,6,1,4,0,65,42,11]);
let top = {}; try { top.mod = String(new WebAssembly.Instance(new WebAssembly.Module(tiny)).exports.f()); } catch (e) { top.mod = "ERR " + String(e).slice(0,120); } try { top.fn = String(new Function("return 7")()); } catch (e) { top.fn = "ERR " + String(e).slice(0,120); }
const t = async (f) => { try { return "ok " + String(await f()); } catch (e) { return "ERR " + String(e).slice(0, 160); } };
export default class extends WorkerEntrypoint { async run() { return { top,
  declared: await t(async () => (await WebAssembly.instantiate(declared)).exports.f()),
  compileBytes: await t(async () => (await WebAssembly.instantiate(await WebAssembly.compile(tiny))).exports.f()),
  syncModule: await t(() => new WebAssembly.Instance(new WebAssembly.Module(tiny)).exports.f()),
  instantiateBytes: await t(async () => (await WebAssembly.instantiate(tiny)).instance.exports.f()),
  newFunction: await t(() => new Function("return 7")()),
  evalArrow: await t(() => eval("(() => 8)")()),
  memGrow: await t(() => { const m = new WebAssembly.Memory({ initial: 1, maximum: 65536 }); m.grow(4000); return m.buffer.byteLength; }),
}; } }`;
const tiny = new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,7,5,1,1,102,0,0,10,6,1,4,0,65,42,11]);
export default { async fetch(req, env) {
  const w = env.LOADER.get("probe-" + Date.now(), async () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": PROBE, "m.wasm": { wasm: tiny.buffer } }, globalOutbound: null }));
  let outer; try { outer = "ok " + (await WebAssembly.instantiate(await WebAssembly.compile(tiny))).exports.f(); } catch (e) { outer = "ERR " + String(e); }
  return Response.json({ outer, loaded: await w.getEntrypoint().run() });
} };
