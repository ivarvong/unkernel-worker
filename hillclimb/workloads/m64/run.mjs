import { readFileSync } from "node:fs";
const ns = [200000000, 20, 40000000, 40, 40], names = ["int LCG", "array walk 16 MiB", "pointer chase 16-24 MiB", "byte loop 4 MiB", "hash bytes 4 MiB"];
const res = {};
for (const f of ["m32.wasm", "m64.wasm"]) { const { instance } = await WebAssembly.instantiate(readFileSync(f)); res[f] = [];
	for (let k = 0; k < 5; k++) { let best = 1e9, s; for (let r = 0; r < 4; r++) { const t = performance.now(); s = instance.exports.run(k, ns[k]); best = Math.min(best, performance.now() - t); } res[f].push([best, String(s)]); } }
const nat = readFileSync(0, "utf8").trim().split("\n").map((l) => l.split(" "));
console.log("bench".padEnd(26), "native".padStart(8), "wasm32".padStart(8), "wasm64".padStart(8), " w32/nat w64/nat w64/w32  same");
for (let k = 0; k < 5; k++) { const n = +nat[k][1], a = res["m32.wasm"][k], b = res["m64.wasm"][k];
	console.log(names[k].padEnd(26), n.toFixed(0).padStart(8), a[0].toFixed(0).padStart(8), b[0].toFixed(0).padStart(8), (a[0] / n).toFixed(2).padStart(8), (b[0] / n).toFixed(2).padStart(7), (b[0] / a[0]).toFixed(2).padStart(7), " ", a[1] === nat[k][2] && b[1] === nat[k][2]); }
