// fold.ts <log.kwtel.gz> [out-prefix]: offline decode (no symbols unless KWTEL_ROOT is a host dir of guest files)
import { readFileSync, writeFileSync, openSync, readSync, closeSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { TelDecoder, folded, foldedText, flameSvg, KWT } from "../js/core/kwtel-report.ts";
const [log, out] = process.argv.slice(2);
const b = gunzipSync(readFileSync(log!));
const d = new TelDecoder();
d.feedLog(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
const root = process.env.KWTEL_ROOT;
const read = root ? async (p: string, off: number, len: number) => { const f = root + p; if (!existsSync(f)) return undefined; const fd = openSync(f, "r"); const u = new Uint8Array(len); const n = readSync(fd, u, 0, len, off); closeSync(fd); return u.subarray(0, n); } : undefined;
const types = new Map<number, number>();
{ const dv = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let p = 0; p + 16 <= b.length;) { const t = dv.getUint16(p, true), l = dv.getUint16(p + 2, true); if (l < 16) break; types.set(t, (types.get(t) ?? 0) + 1); p += l; } }
const names = Object.fromEntries(Object.entries(KWT).map(([k, v]) => [v, k]));
console.log("records", d.records, Object.fromEntries([...types].map(([t, n]) => [names[t] ?? t, n])), "samples", d.samples.length, "stacks", d.stacks.length, "files", d.files.length, "period", d.period, "span s", ((d.lastTs - d.firstTs) / 1e9).toFixed(2));
const f = await folded(d, read, { seconds: Number(process.env.SECONDS_WIN) || 0, modules: !!process.env.MODULES });
console.log("folded lines", f.lines.size, "samples", f.samples, "symbolized frames", f.symbolized);
const top = [...f.lines].sort((a, b) => b[1] - a[1]).slice(0, 8);
for (const [l, n] of top) console.log(n, l.slice(0, 300));
if (out) { writeFileSync(out + ".folded", foldedText(f)); writeFileSync(out + ".svg", flameSvg(f.lines, process.env.TITLE ?? "kwtel", `${f.samples} samples x ${d.period} insns`)); }
