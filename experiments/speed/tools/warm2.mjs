// warm2.mjs <repo> [part parts]: put every module of the checkout into NODE_COMPILE_CACHE without running it.
// Each file is imported through a wrapper whose first import throws while evaluating: ESM compiles (and so
// caches) the whole graph at link time, then evaluates depth first in order, so nothing of the file runs.
import { readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { flushCompileCache, getCompileCacheDir } from 'node:module';
const [root, part = '0', parts = '1'] = process.argv.slice(2);
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); if (f === 'node_modules' || f.startsWith('.')) return []; return statSync(p).isDirectory() ? walk(p) : [p]; });
const dirs = ['src', 'test', 'tools', 'scripts', 'examples', 'bench'].map((d) => join(root, d));
const files = dirs.flatMap((d) => { try { return walk(d); } catch { return []; } })
  .filter((f) => /\.(ts|mts)$/.test(f) && !f.endsWith('.d.ts') && !f.includes('/tools/live/lib/'))
  .filter((_, i) => i % Number(parts) === Number(part));
const tmp = '/tmp/warm2'; mkdirSync(tmp, { recursive: true });
writeFileSync(`${tmp}/boom.mjs`, 'throw new Error("warm2: stop before evaluation");\n');
let ok = 0, bad = 0;
for (const [i, f] of files.entries()) {
  const w = `${tmp}/w${i}.mjs`;
  writeFileSync(w, `import ${JSON.stringify(pathToFileURL(`${tmp}/boom.mjs`).href)};\nimport ${JSON.stringify(pathToFileURL(f).href)};\n`);
  try { await import(pathToFileURL(w).href); bad++; console.log('ran?!', f); }
  catch (e) { if (String(e?.message).startsWith('warm2:')) ok++; else { bad++; console.log('skip', f, String(e).slice(0, 160)); } }
}
flushCompileCache();
console.log(`warm2: ${ok} files compiled, ${bad} failed, cache ${getCompileCacheDir()}`);
