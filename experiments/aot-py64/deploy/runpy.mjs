// runpy.mjs ARGV... : run src/aot/pyrun.js.txt under node with wasm/ + vfs.bin (the exact inputs uploaded to R2)
import fs from 'node:fs'; import path from 'node:path';
const W = path.dirname(new URL(import.meta.url).pathname);
fs.copyFileSync(process.env.PYRUN, W + '/pyrun.mjs');
const { runPy, parseVfs, PAGES } = await import(W + '/pyrun.mjs');
const REL = { 'lib_ld-musl-aarch64.so.1': '/lib/ld-musl-aarch64.so.1', 'usr_bin_python3.12': '/usr/bin/python3.12', 'usr_lib_libpython3.12.so.1.0': '/usr/lib/libpython3.12.so.1.0', 'usr_lib_python3.12_lib-dynload_math.cpython-312-aarch64-linux-musl.so': '/usr/lib/python3.12/lib-dynload/math.cpython-312-aarch64-linux-musl.so' };
const mods = {}; for (const [f, rel] of Object.entries(REL)) mods[rel] = new WebAssembly.Module(fs.readFileSync(`${W}/wasm/${f}.wasm`));
const vfs = parseVfs(fs.readFileSync(W + '/vfs.bin'));
const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES });
for (let i = 0; i < +(process.env.REPS || 1); i++) {
  const t = performance.now(); const r = runPy({ mods, vfs, argv: process.argv.slice(2), files: process.env.MAINPY ? { '/bench/main.py': process.env.MAINPY } : {}, memory, now: process.env.FROZEN ? () => 0 : () => performance.now() });
  console.log(JSON.stringify({ ms: +(performance.now() - t).toFixed(1), ...r }));
}
