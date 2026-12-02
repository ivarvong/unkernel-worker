// node inst.mjs : compile once, then N fresh instances from the compiled Module running `-c pass`; times compile, instantiate, run
import { WASI } from 'node:wasi'; import { readFileSync } from 'node:fs';
const bytes = readFileSync(process.env.PYWASM), H = process.env.PYHOME;
let t = performance.now(); const mod = await WebAssembly.compile(bytes); const compileMs = performance.now() - t;
const rows = [];
for (let i = 0; i < 6; i++) {
  const wasi = new WASI({ version: 'preview1', args: ['python', '-c', process.env.CODE || 'pass'], env: { PYTHONHOME: H }, preopens: { '/': '/' }, returnOnExit: true });
  t = performance.now(); const inst = await WebAssembly.instantiate(mod, wasi.getImportObject()); const im = performance.now() - t;
  t = performance.now(); const rc = wasi.start(inst); rows.push({ instMs: +im.toFixed(2), runMs: +(performance.now() - t).toFixed(1), rc });
}
console.log(JSON.stringify({ compileMs: +compileMs.toFixed(1), rows }));
