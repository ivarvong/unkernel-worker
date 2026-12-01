const B = "http://127.0.0.1:8895";
const t = async (p) => { const s = performance.now(); const r = await fetch(B + p); const b = await r.text(); return [performance.now() - s, b]; };
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
for (const p of ["/noop", "/micro?scale=1", "/loader/micro?scale=1&id=a"]) {
  const ms = []; let body;
  for (let i = 0; i < 7; i++) { const [m, b] = await t(p); ms.push(m); body = b; }
  console.log(JSON.stringify({ p, first: +ms[0].toFixed(1), median: +med(ms.slice(1)).toFixed(1), body: body.slice(0, 160) }));
}
// per-bench: scale 1 vs scale 0 difference isolates nothing; instead time scale 1 and scale 3 to get per-scale cost
for (const sc of [3]) { const ms = []; for (let i = 0; i < 5; i++) ms.push((await t(`/micro?scale=${sc}`))[0]); console.log("micro scale", sc, +med(ms).toFixed(1)); }
// HTTP handler: 200 sequential requests (undici keep-alive)
for (let k = 0; k < 3; k++) {
  const lat = []; const s = performance.now();
  for (let i = 0; i < 200; i++) { const a = performance.now(); await (await fetch(`${B}/api/items/a${i}?n=20`)).text(); lat.push(performance.now() - a); }
  const tot = performance.now() - s; lat.sort((a, b) => a - b);
  console.log(JSON.stringify({ http: k, rps: +(200 / tot * 1000).toFixed(1), p50: +lat[100].toFixed(2), p99: +lat[198].toFixed(2) }));
}
