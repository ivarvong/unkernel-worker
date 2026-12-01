export function run(scale = 1) {
  const a = new Uint8Array(4 << 20), b = new Uint8Array(4 << 20);
  for (let i = 0; i < a.length; i++) { a[i] = i & 255; b[i] = (i * 7) & 255; }
  const t = performance.now();
  let s = 0;
  for (let r = 0; r < 5 * scale; r++) for (let i = 0; i < a.length; i += 4) { for (let k = 0; k < 4; k++) { const d = a[i + k] - b[i + k]; s += d * d; } }
  return { ms: performance.now() - t, s };
}
console.log(JSON.stringify(run(1)), JSON.stringify(run(1)));
