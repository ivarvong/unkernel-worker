// CPU microbenches. Usage: node micro.mjs [scale]  (scale 1 = guest-sized). Prints one JSON line.
// Also importable: export run(scale) for the workerd isolate.
export function run(scale = 1, now = () => performance.now()) {
  const res = {};
  const time = (name, fn) => { const t = now(); const v = fn(); res[name] = +(now() - t).toFixed(2); res[name + "_chk"] = v; };
  // JSON: build a ~100 KB document once, parse+stringify it n times
  const doc = { items: Array.from({ length: 600 }, (_, i) => ({ id: i, name: "item" + i, tags: ["a", "b", "c" + (i % 7)], price: i * 1.25, ok: i % 3 === 0, nested: { x: i, y: [i, i + 1, i + 2] } })) };
  const text = JSON.stringify(doc);
  time("json", () => { let n = 0; for (let k = 0; k < 20 * scale; k++) { const o = JSON.parse(text); n += JSON.stringify(o).length; } return n; });
  // regex: scan a log-like text for several patterns
  const lines = Array.from({ length: 2000 }, (_, i) => `2026-11-29T12:${String(i % 60).padStart(2, "0")}:00Z GET /api/v1/items/${i}?q=${i * 7} 200 ${i % 500}ms ua="Mozilla/5.0 (X11) node/${i % 24}"`).join("\n");
  time("regex", () => { let n = 0; const re1 = /GET \/api\/v1\/items\/(\d+)\?q=(\d+) (\d{3}) (\d+)ms/g, re2 = /ua="([^"]*)"/g; for (let k = 0; k < 5 * scale; k++) { for (const m of lines.matchAll(re1)) n += +m[4]; for (const m of lines.matchAll(re2)) n += m[1].length; n += lines.replace(/\d+/g, "#").length; } return n; });
  // hot loop: integer and float arithmetic
  time("loop", () => { let a = 0, b = 1.5; for (let i = 0; i < 3_000_000 * scale; i++) { a = (a + i * 31) | 0; b = b * 1.000001 + (i & 7); } return a + Math.round(b) % 1000; });
  // string building: concat, template, join, split
  time("string", () => { let n = 0; for (let k = 0; k < 10 * scale; k++) { let s = ""; for (let i = 0; i < 5000; i++) s += `<td class="c${i % 9}">${i}</td>`; const parts = s.split("</td>"); n += parts.join("|").length + s.toUpperCase().length; } return n; });
  // object/Map churn (typical app code)
  time("objmap", () => { let n = 0; for (let k = 0; k < 4 * scale; k++) { const m = new Map(); for (let i = 0; i < 20000; i++) m.set("k" + i, { i, v: [i] }); for (let i = 0; i < 20000; i += 3) n += m.get("k" + i).i; const arr = [...m.values()].map((o) => o.i * 2).filter((x) => x % 5 === 0).sort((a, b) => b - a); n += arr.length; } return n; });
  res.total = +["json", "regex", "loop", "string", "objmap"].reduce((s, k) => s + res[k], 0).toFixed(2);
  return res;
}
if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("micro.mjs")) {
  const scale = Number(process.argv[2] ?? 1);
  console.log(JSON.stringify(run(scale)));
}
