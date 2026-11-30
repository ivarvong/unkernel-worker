import { readFileSync, readdirSync } from 'node:fs';
import { readPNG, compare } from './png-oracle.ts';
const REF = new URL('../fixtures/ref/', import.meta.url).pathname;
const names = readdirSync(REF).filter((n) => n.endsWith('.png')).slice(0, 40);
let t = performance.now(); const imgs = names.map((n) => readPNG(readFileSync(REF + n)));
const tRead = performance.now() - t;
t = performance.now(); let d = 0; for (let r = 0; r < 3; r++) for (const im of imgs) d += compare(im, im).diff;
const tCmp = performance.now() - t;
console.log(JSON.stringify({ n: imgs.length, px: imgs.reduce((a, i) => a + i.px.length, 0), readMs: +tRead.toFixed(0), compareMs: +tCmp.toFixed(0), d }));
