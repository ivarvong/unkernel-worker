// node run.mjs args... : python.wasm under node:wasi, host / preopened as /, PYTHONHOME = this dir
import { WASI } from 'node:wasi'; import { readFileSync } from 'node:fs'; import { dirname } from 'node:path';
const D = dirname(new URL(import.meta.url).pathname);
const wasi = new WASI({ version: 'preview1', args: ['python', ...process.argv.slice(2)], env: { PYTHONHOME: (process.env.PYHOME || D), HOME: '/', PYTHONDONTWRITEBYTECODE: '1' }, preopens: { '/': '/' }, returnOnExit: true });
const t0 = performance.now();
const mod = await WebAssembly.compile(readFileSync((process.env.PYWASM || D + '/python.wasm')));
const inst = await WebAssembly.instantiate(mod, wasi.getImportObject());
const t1 = performance.now();
const code = wasi.start(inst);
if (process.env.PYWASM_STATS) process.stderr.write(`WASMSTATS compileMs=${(t1-t0).toFixed(0)} runMs=${(performance.now()-t1).toFixed(0)} memBytes=${inst.exports.memory.buffer.byteLength}\n`);
process.exitCode = code;
