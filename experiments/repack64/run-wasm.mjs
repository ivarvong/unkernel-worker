// SPDX-License-Identifier: MIT
// run-wasm.mjs <wasm> args...  - runs repack64.wasm under node WASI with memory = WebAssembly.Memory({maximum: 1024})
// (64 MiB hard cap). The guest sees one preopened directory, REPACK64_ROOT (default: the current directory),
// at the same absolute path, so every path argument must be absolute and inside it. Prints declared limits and the peak (final, memory never shrinks) page count to stderr.
import { readFileSync } from 'node:fs';
import { WASI } from 'node:wasi';

const [wasmPath, ...args] = process.argv.slice(2);
const bytes = readFileSync(wasmPath);

// parse the import section for env.memory limits (declared by the linker: --max-memory)
function memImportLimits(b) {
  let p = 8;
  const u = () => { let r = 0, s = 0, c; do { c = b[p++]; r |= (c & 127) << s; s += 7; } while (c & 128); return r >>> 0; };
  while (p < b.length) {
    const id = b[p++]; const len = u(); const end = p + len;
    if (id === 2) {
      const n = u();
      for (let i = 0; i < n; i++) {
        const ml = u(); const m = b.subarray(p, p + ml).toString(); p += ml;
        const fl = u(); const f = b.subarray(p, p + fl).toString(); p += fl;
        const kind = b[p++];
        if (kind === 0) u(); else if (kind === 1) { p++; const fg = u(); u(); if (fg & 1) u(); }
        else if (kind === 2) { const fg = u(); const min = u(); const max = (fg & 1) ? u() : null; if (m === 'env' && f === 'memory') return { min, max }; }
        else if (kind === 3) { p += 2; }
      }
    }
    p = end;
  }
  throw new Error('no env.memory import');
}
const lim = memImportLimits(bytes);
const MAX_PAGES = 1024; // 64 MiB
if (lim.max === null || lim.max > MAX_PAGES) throw new Error(`module declares max ${lim.max} pages > ${MAX_PAGES}`);
const ROOT = process.env.REPACK64_ROOT ?? process.cwd();
const memory = new WebAssembly.Memory({ initial: lim.min, maximum: MAX_PAGES });
const wasi = new WASI({ version: 'preview1', args: ['repack64', ...args], env: { REPACK64_LEVEL: process.env.REPACK64_LEVEL ?? '6' }, preopens: { [ROOT]: ROOT }, returnOnExit: true });
const mod = await WebAssembly.compile(bytes);
const inst = await WebAssembly.instantiate(mod, { env: { memory }, wasi_snapshot_preview1: wasi.wasiImport });
const t0 = performance.now();
const rc = wasi.start(inst);
const pages = memory.buffer.byteLength / 65536;
process.stderr.write(`wasm: declared min=${lim.min} max=${lim.max} pages; runner maximum=${MAX_PAGES} pages (64 MiB); peak=${pages} pages = ${(pages / 16).toFixed(2)} MiB; rc=${rc}; ${((performance.now() - t0) / 1000).toFixed(2)}s\n`);
process.exitCode = rc;
