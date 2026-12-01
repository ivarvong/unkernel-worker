// Local Node compile/instantiate fingerprint of a kernel wasm. Not production.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename } from "node:path";

const path = process.argv[2];
const out = process.argv[3];
if (!path) {
  console.error("usage: measure-wasm.mjs <unkernel.wasm> [out.json]");
  process.exit(2);
}
const buf = await readFile(path);
const sha256 = createHash("sha256").update(buf).digest("hex");
const repeats = Number(process.env.REPEATS ?? 7);
const compile = [];
const instantiate = [];
let lastMod;
const jitNames = [];
for (let i = 0; i < repeats; i++) {
  const t0 = process.hrtime.bigint();
  const mod = await WebAssembly.compile(buf);
  const t1 = process.hrtime.bigint();
  compile.push(Number(t1 - t0) / 1e6);
  lastMod = mod;
  if (i === 0) {
    for (const im of WebAssembly.Module.imports(mod)) {
      if (String(im.name).includes("jit")) jitNames.push(`${im.module}.${im.name}`);
    }
  }
  const imports = {};
  for (const im of WebAssembly.Module.imports(mod)) {
    const ns = (imports[im.module] ??= {});
    if (im.kind === "function") ns[im.name] = () => 0;
    else if (im.kind === "global") ns[im.name] = 0;
    else if (im.kind === "memory") ns[im.name] = new WebAssembly.Memory({ initial: 1 });
    else if (im.kind === "table") ns[im.name] = new WebAssembly.Table({ initial: 0, element: "anyfunc" });
  }
  try {
    const t2 = process.hrtime.bigint();
    const inst = await WebAssembly.instantiate(mod, imports);
    const t3 = process.hrtime.bigint();
    instantiate.push({
      ok: true,
      ms: Number(t3 - t2) / 1e6,
      exports: Object.keys(inst.exports).sort(),
    });
  } catch (e) {
    instantiate.push({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
function med(xs) {
  const a = [...xs].filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
const report = {
  label: "local-node24",
  at: new Date().toISOString(),
  path,
  name: basename(path),
  sizeBytes: buf.length,
  sha256,
  imports: lastMod ? WebAssembly.Module.imports(lastMod).length : null,
  exports: lastMod ? WebAssembly.Module.exports(lastMod).map((e) => e.name) : [],
  jitImports: jitNames,
  kw_host_jit_compile: buf.includes(Buffer.from("kw_host_jit_compile")),
  kw_host_jit_caps: buf.includes(Buffer.from("kw_host_jit_caps")),
  compileMs: compile.map((x) => +x.toFixed(3)),
  compileMsP50: compile.length ? +med(compile).toFixed(3) : null,
  compileMsFirst: compile[0] != null ? +compile[0].toFixed(3) : null,
  instantiate: instantiate.map((r) => (r.ok ? { ok: true, ms: +r.ms.toFixed(3) } : r)),
};
const text = JSON.stringify(report, null, 2);
if (out) await writeFile(out, text);
console.log(text);
