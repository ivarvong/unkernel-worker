// compare() from png-oracle.ts, on fresh arrays, standalone
function compare(ref, ours) {
  let s = 0, n = 0, exact = 0, maxd = 0;
  for (let i = 0; i < ref.px.length; i += 4) {
    let same = true;
    for (let k = 0; k < 4; k++) {
      const d = ref.px[i + k] - ours.px[i + k];
      if (d !== 0) same = false;
      if (k < 3) { s += d * d; n++; }
      if (Math.abs(d) > maxd) maxd = Math.abs(d);
    }
    if (same) exact++;
  }
  return { rms: Math.sqrt(s / n), exact: exact / (ref.px.length / 4), diff: ref.px.length / 4 - exact, maxd };
}
const im = { w: 1000, h: 1000, px: new Uint8Array(4e6) };
for (let i = 0; i < im.px.length; i++) im.px[i] = i * 13;
let t = performance.now(); for (let r = 0; r < 10; r++) compare(im, im); console.log("compare x10 4MB", Math.round(performance.now() - t), "ms");
