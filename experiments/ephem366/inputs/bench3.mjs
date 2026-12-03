// ../../.../bench2.ts
import { readFileSync } from "node:fs";

// packages/core/src/linalg.ts
var add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], norm = (a) => Math.hypot(a[0], a[1], a[2]), cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
], mxv = (m, v) => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2]
], mtxv = (m, v) => [
  // transpose(m) · v
  m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
  m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
  m[2] * v[0] + m[5] * v[1] + m[8] * v[2]
], mxm = (a, b) => {
  let r = (i, j) => a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return [r(0, 0), r(0, 1), r(0, 2), r(1, 0), r(1, 1), r(1, 2), r(2, 0), r(2, 1), r(2, 2)];
};
var rotX = (t) => {
  let c = Math.cos(t), s = Math.sin(t);
  return [1, 0, 0, 0, c, -s, 0, s, c];
};
var rotZ = (t) => {
  let c = Math.cos(t), s = Math.sin(t);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}, DEG = Math.PI / 180, ASEC = Math.PI / 648e3, TAU = 2 * Math.PI, wrap360 = (d) => (d % 360 + 360) % 360;

// packages/core/src/horizon.ts
var K_TERRESTRIAL = 0.13, R_MEAN_M = 63710088e-1, seaDip = (hMsl) => hMsl <= 0 ? 0 : Math.sqrt(1 - K_TERRESTRIAL) * Math.acos(R_MEAN_M / (R_MEAN_M + hMsl)) / DEG, horizonOf = (spec, hMsl) => {
  let s = spec ?? "sea";
  if (s === "sea") {
    let d = seaDip(hMsl);
    return { kind: "sea", altitude: -d, dip: d };
  }
  return s === "geometric" ? { kind: "geometric", altitude: 0, dip: null } : { kind: "custom", altitude: s, dip: null };
}, T_DEFAULT = 10, P_DEFAULT = 1010, REFRACTION_FLOOR = Math.sqrt(7.31) - 4.4, REFRACTION_CEIL = 89.9, cotB = (a) => 1 / Math.tan((a + 7.31 / (a + 4.4)) * DEG), COT0 = cotB(0), refraction = (a, T2, P) => a > REFRACTION_CEIL || a < REFRACTION_FLOOR ? 0 : 34 / 60 * (P / 1010) * (283 / (273 + T2)) * (cotB(a) / COT0), fixedPoint = (h, T2, P) => {
  let a = Math.max(h, REFRACTION_FLOOR);
  for (let i = 0; i < 100; i++) {
    let next = h + refraction(a, T2, P);
    if (Math.abs(next - a) < 1e-9) return next;
    a = next;
  }
  return a;
}, apparentAltitudeOf = (h, T2, P, lowest) => {
  let floor = Math.max(lowest, REFRACTION_FLOOR);
  if (h < floor - refraction(floor, T2, P)) return null;
  let a = fixedPoint(h, T2, P);
  return a < floor ? null : a;
};
var limbSign = (l) => l === "upper" ? 1 : l === "lower" ? -1 : 0;

// packages/core/src/egm96-bands.ts
var EGM96_BANDS = {
  rows: 361,
  cols: 720,
  stepDeg: 0.5,
  bandRows: 8,
  sha256: "8b6f9c151886b267329dcdfe87825d6215d76e311b3eefc31c3b45bf21a1e075",
  bytes: 287668,
  key: "egm96-30/8b6f9c151886b267.bin",
  bands: [
    [0, 5768, "cc98f41c3d150e87"],
    [5768, 5767, "e36a198f99f9124f"],
    [11535, 5779, "4db63b528afa29c9"],
    [17314, 5822, "8e45444046276da7"],
    [23136, 5870, "a0c9a3e4c9902b4c"],
    [29006, 5959, "e6efc38dc6c4e0db"],
    [34965, 6075, "4ba3ef351dcb9c9a"],
    [41040, 6222, "040cebc1f0f2da23"],
    [47262, 6363, "7aacf1de6b21e4ea"],
    [53625, 6526, "7d9e52e36725b0ca"],
    [60151, 6520, "c01a131032683b20"],
    [66671, 6927, "d580d7f5982b9f17"],
    [73598, 6871, "619c580d6e4e6a28"],
    [80469, 7120, "27c13881d0b5eafd"],
    [87589, 6786, "1257036acc38ca8b"],
    [94375, 6900, "39fbdcdf1c828fe0"],
    [101275, 6904, "63e09f83ed1311c8"],
    [108179, 6967, "31e761a8a3e191f1"],
    [115146, 6896, "437ecba278994786"],
    [122042, 6894, "3b201bd9f049a4a4"],
    [128936, 7079, "1a16de180b080e11"],
    [136015, 6827, "ccea88a2b6482ce0"],
    [142842, 6786, "b2f14ed308e1fe69"],
    [149628, 6824, "8a086ba59885d6af"],
    [156452, 6988, "94ed54f218edbf10"],
    [163440, 6930, "500163c9b7cbcd75"],
    [170370, 6747, "8dbece2ba483997c"],
    [177117, 6681, "2670e0366303c37e"],
    [183798, 6458, "5ccd93eac7153376"],
    [190256, 6354, "dbb833e148fc36ad"],
    [196610, 6405, "cb34eaa86c66631d"],
    [203015, 6340, "11cdefc3650f8324"],
    [209355, 6137, "ef9b9e4e053c0a4f"],
    [215492, 6086, "91be9d40b0d1e35a"],
    [221578, 6087, "c97f5500f72a3517"],
    [227665, 6119, "1912dd985c273d7c"],
    [233784, 6084, "9a1eb68b4da1a51b"],
    [239868, 5960, "58d78e08a796ef59"],
    [245828, 5871, "d788c4b7c004a480"],
    [251699, 5938, "46a895042f46a807"],
    [257637, 6010, "1fba606dbdc131b0"],
    [263647, 5919, "5a2cb0c936ebf7d2"],
    [269566, 5847, "d6217bfa8256d7e6"],
    [275413, 5766, "e53f14a09179daa2"],
    [281179, 5768, "dd9acf2d382fe03a"],
    [286947, 721, "07dbb6dd6b5f6de9"]
  ]
};

// packages/core/src/geoid.ts
var GEOID = {
  model: "EGM96",
  source: "NGA WW15MGH.GRD (15\u2032 grid), subsampled to 30\u2032, bilinear; rounded to 1 cm",
  interpolationErrorM: { rms: 0.12, p99: 0.49, max: 3.48 }
}, { rows, cols, stepDeg, bandRows } = EGM96_BANDS, GEOID_BANDS = EGM96_BANDS.bands.length, source = (b) => {
  throw new Error(`EGM96 geoid band ${b}: no band source installed (setGeoidSource)`);
}, decoded = [], setGeoidSource = (s) => {
  source = s, decoded = [];
}, decodeGeoidBand = (b, bin) => {
  let n = Math.min(bandRows, rows - b * bandRows), g = new Int16Array(n * cols), p = 0;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < cols; j++) {
      let z = 0, shift = 0, c;
      do {
        if (p >= bin.length) throw new RangeError(`EGM96 band ${b}: truncated at node ${i * cols + j}`);
        c = bin[p++], z += (c & 127) * 2 ** shift, shift += 7;
      } while (c & 128);
      let r = z % 2 ? -(z + 1) / 2 : z / 2, k = i * cols + j, pred = i === 0 ? j === 0 ? 0 : g[k - 1] : j === 0 ? g[k - cols] : g[k - cols] + g[k - 1] - g[k - cols - 1];
      g[k] = pred + r;
    }
  if (p !== bin.length) throw new RangeError(`EGM96 band ${b}: ${bin.length - p} trailing bytes`);
  return g;
}, band = (b) => decoded[b] ??= decodeGeoidBand(b, source(b));
var rowOf = (lat) => Math.min(Math.floor(Math.min(Math.max((90 - lat) / stepDeg, 0), rows - 1)), rows - 2);
var geoidUndulation = (lat, lon) => {
  let y = Math.min(Math.max((90 - lat) / stepDeg, 0), rows - 1), x = (lon % 360 + 360) % 360 / stepDeg, i = rowOf(lat), j = Math.floor(x) % cols, j1 = (j + 1) % cols, fy = y - i, fx = x - Math.floor(x), at2 = (r, c) => band(Math.floor(r / bandRows))[r % bandRows * cols + c] / 100;
  return at2(i, j) * (1 - fy) * (1 - fx) + at2(i, j1) * (1 - fy) * fx + at2(i + 1, j) * fy * (1 - fx) + at2(i + 1, j1) * fy * fx;
}, observerHeights = (lat, lon, height, ref) => {
  let N2 = geoidUndulation(lat, lon);
  return height === void 0 ? { heightEllipsoid: N2, heightMsl: 0, geoidUndulation: N2, heightRef: "default" } : (ref ?? "ellipsoid") === "msl" ? { heightEllipsoid: height + N2, heightMsl: height, geoidUndulation: N2, heightRef: "msl" } : { heightEllipsoid: height, heightMsl: height - N2, geoidUndulation: N2, heightRef: "ellipsoid" };
};

// packages/core/src/block.ts
var DE440 = {
  file: "linux_p1550p2650.440",
  url: "https://ssd.jpl.nasa.gov/ftp/eph/planets/Linux/de440/linux_p1550p2650.440",
  sizeBytes: 102272352,
  sha256: "29915576d0a6555766b99485ac3056ee415e86df4fce282611c31afb329ad062",
  numde: 440,
  jdStart: 22871845e-1,
  jdEnd: 26889765e-1,
  blockDays: 32,
  ncoeff: 1018,
  recBytes: 8144,
  // 8144
  nBlocks: 12556,
  au: 1495978707e-1,
  emrat: 81.30056822149722,
  // ipt: [coeffOffset (1-based doubles within record), ncoef per component, n sub-intervals]
  ipt: [
    [3, 14, 4],
    // 0 Mercury
    [171, 10, 2],
    // 1 Venus
    [231, 13, 2],
    // 2 EMB
    [309, 11, 1],
    // 3 Mars
    [342, 8, 1],
    // 4 Jupiter
    [366, 7, 1],
    // 5 Saturn
    [387, 6, 1],
    // 6 Uranus
    [405, 6, 1],
    // 7 Neptune
    [423, 6, 1],
    // 8 Pluto
    [441, 13, 8],
    // 9 Moon (geocentric)
    [753, 11, 2],
    // 10 Sun
    [819, 10, 4],
    // 11 Nutations (Δψ, Δε) — 2 components
    [899, 10, 4]
    // 12 Librations — 3 components
  ]
}, Body = {
  Mercury: 0,
  Venus: 1,
  EMB: 2,
  Mars: 3,
  Jupiter: 4,
  Saturn: 5,
  Uranus: 6,
  Neptune: 7,
  Pluto: 8,
  Moon: 9,
  Sun: 10,
  Nutations: 11,
  Librations: 12
}, ncomp = (b) => b === 11 ? 2 : 3, blockIndex = (jdTdb) => Math.min(DE440.nBlocks - 1, Math.floor((jdTdb - DE440.jdStart) / DE440.blockDays));
var coeffs = /* @__PURE__ */ new WeakMap(), T = Array.from({ length: 16 }, () => 0), dT = Array.from({ length: 16 }, () => 0), sp = 0, sv = 0, series = (f, o, n, withVel) => {
  let p = 0, v = 0;
  if (withVel)
    for (let k = 0; k < n; k++) {
      let a = f[o + k];
      p += a * T[k], v += a * dT[k];
    }
  else for (let k = 0; k < n; k++) p += f[o + k] * T[k];
  sp = p, sv = v;
}, evalBlock = (block, body, jdTdb, withVel = !0) => {
  if (block.byteLength !== DE440.recBytes)
    throw new RangeError(`block is ${block.byteLength} B, expected ${DE440.recBytes}`);
  let f = coeffs.get(block);
  f || (f = Array.from(new Float64Array(block)), coeffs.set(block, f));
  let jd0 = f[0], jd1 = f[1];
  if (jdTdb < jd0 || jdTdb > jd1) throw new RangeError(`jd ${jdTdb} outside block [${jd0}, ${jd1}]`);
  let ipt = DE440.ipt[body], off1 = ipt[0], n = ipt[1], nsub = ipt[2], nc = ncomp(body), subDays = (jd1 - jd0) / nsub, sub2 = Math.min(nsub - 1, Math.floor((jdTdb - jd0) / subDays)), t0 = jd0 + sub2 * subDays, tc = 2 * (jdTdb - t0) / subDays - 1, base = off1 - 1 + sub2 * n * nc;
  T[0] = 1, dT[0] = 0, n > 1 && (T[1] = tc, dT[1] = 1);
  for (let k = 2; k < n; k++) T[k] = 2 * tc * T[k - 1] - T[k - 2];
  if (withVel) for (let k = 2; k < n; k++) dT[k] = 2 * T[k - 1] + 2 * tc * dT[k - 1] - dT[k - 2];
  let velScale = 2 / subDays;
  series(f, base, n, withVel);
  let x = sp, vx = sv * velScale;
  series(f, base + n, n, withVel);
  let y = sp, vy = sv * velScale, z = 0, vz = 0;
  return nc === 3 && (series(f, base + 2 * n, n, withVel), z = sp, vz = sv * velScale), { pos: [x, y, z], vel: [vx, vy, vz] };
};

// packages/core/src/ephemeris.ts
var AU_KM = DE440.au, C_KM_PER_DAY = 299792.458 * 86400, at = (src2, body, jdTdb, withVel = !0) => evalBlock(src2(blockIndex(jdTdb)), body, jdTdb, withVel), earthFrom = (emb, moon) => {
  let k = 1 / (1 + DE440.emrat);
  return { pos: sub(emb.pos, scale(moon.pos, k)), vel: sub(emb.vel, scale(moon.vel, k)) };
}, earthSsb = (src2, jdTdb) => earthFrom(at(src2, Body.EMB, jdTdb), at(src2, Body.Moon, jdTdb)), sunSsb = (src2, jdTdb, withVel = !0) => at(src2, Body.Sun, jdTdb, withVel), moonSsb = (src2, jdTdb, withVel = !0) => {
  let m = at(src2, Body.Moon, jdTdb, withVel), e = earthFrom(at(src2, Body.EMB, jdTdb, withVel), m);
  return { pos: add(e.pos, m.pos), vel: add(e.vel, m.vel) };
}, nutation = (src2, jdTdb) => {
  let n = at(src2, Body.Nutations, jdTdb, !1);
  return [n.pos[0], n.pos[1]];
}, bodySsb = (src2, body, jdTdb) => (body === "sun" ? sunSsb(src2, jdTdb, !1) : moonSsb(src2, jdTdb, !1)).pos;

// packages/core/src/time.ts
var UNIX_EPOCH_JD = 24405875e-1, LEAPS = [
  ["1972-01-01", 10],
  ["1972-07-01", 11],
  ["1973-01-01", 12],
  ["1974-01-01", 13],
  ["1975-01-01", 14],
  ["1976-01-01", 15],
  ["1977-01-01", 16],
  ["1978-01-01", 17],
  ["1979-01-01", 18],
  ["1980-01-01", 19],
  ["1981-07-01", 20],
  ["1982-07-01", 21],
  ["1983-07-01", 22],
  ["1985-07-01", 23],
  ["1988-01-01", 24],
  ["1990-01-01", 25],
  ["1991-01-01", 26],
  ["1992-07-01", 27],
  ["1993-07-01", 28],
  ["1994-07-01", 29],
  ["1996-01-01", 30],
  ["1997-07-01", 31],
  ["1999-01-01", 32],
  ["2006-01-01", 33],
  ["2009-01-01", 34],
  ["2012-07-01", 35],
  ["2015-07-01", 36],
  ["2017-01-01", 37]
].map(([d, s]) => [Date.parse(`${d}T00:00:00Z`), s]), SUPPORTED = {
  fromMs: Date.parse("1972-01-01T00:00:00Z"),
  toMs: Date.parse("2150-01-01T00:00:00Z")
}, taiMinusUtc = (utcMs) => {
  for (let i = LEAPS.length - 1; i >= 0; i--) if (utcMs >= LEAPS[i][0]) return LEAPS[i][1];
  return 10;
}, tdbMinusTt = (jdTt) => {
  let t = (jdTt - 2451545) / 36525;
  return 1657e-6 * Math.sin(628.3076 * t + 6.2401) + 22e-6 * Math.sin(575.3385 * t + 4.297) + 14e-6 * Math.sin(1256.6152 * t + 6.1969) + 5e-6 * Math.sin(606.9777 * t + 4.0212) + 5e-6 * Math.sin(52.9691 * t + 0.4444) + 2e-6 * Math.sin(21.3299 * t + 5.5431) + 1e-5 * t * Math.sin(628.3076 * t + 4.249);
}, instant = (utcMs, dut1 = 0) => {
  let jdUtc = utcMs / 864e5 + UNIX_EPOCH_JD, ttMinusUtc = taiMinusUtc(utcMs) + 32.184, jdTT = jdUtc + ttMinusUtc / 86400;
  return {
    utcMs,
    jdUtc,
    jdTT,
    jdTDB: jdTT + tdbMinusTt(jdTT) / 86400,
    jdUT1: jdUtc + dut1 / 86400,
    dut1,
    deltaT: ttMinusUtc - dut1
  };
};
var isoMs = (utcMs) => new Date(Math.round(utcMs)).toISOString();

// packages/core/src/frames.ts
var BIAS = (() => {
  let xi0 = -0.016617 * ASEC, eta0 = -68192e-7 * ASEC, da0 = -0.0146 * ASEC, yx = -da0, zx = xi0, xy = da0, zy = eta0, xz = -xi0, yz = -eta0;
  return [
    1 - 0.5 * (yx * yx + zx * zx),
    xy,
    xz,
    yx,
    1 - 0.5 * (yx * yx + zy * zy),
    yz,
    zx,
    zy,
    1 - 0.5 * (zy * zy + zx * zx)
  ];
})(), meanObliquity = (jdTdb) => {
  let t = (jdTdb - 2451545) / 36525;
  return (((((-434e-10 * t - 576e-9) * t + 20034e-7) * t - 1831e-7) * t - 46.836769) * t + 84381.406) * ASEC;
}, precession = (jdTdb) => {
  let t = (jdTdb - 2451545) / 36525, eps0 = 84381.406, psia = ((((-951e-10 * t + 132851e-9) * t - 114045e-8) * t - 1.0790069) * t + 5038.481507) * t, omegaa = ((((3337e-10 * t - 467e-9) * t - 772503e-8) * t + 0.0512623) * t - 0.025754) * t + eps0, chia = ((((-56e-9 * t + 170663e-9) * t - 121197e-8) * t - 2.3814292) * t + 10.556403) * t, sa = Math.sin(eps0 * ASEC), ca = Math.cos(eps0 * ASEC), sb = Math.sin(-psia * ASEC), cb = Math.cos(-psia * ASEC), sc = Math.sin(-omegaa * ASEC), cc = Math.cos(-omegaa * ASEC), sd = Math.sin(chia * ASEC), cd = Math.cos(chia * ASEC);
  return [
    cd * cb - sb * sd * cc,
    cd * sb * ca + sd * cc * cb * ca - sa * sd * sc,
    cd * sb * sa + sd * cc * cb * sa + ca * sd * sc,
    -sd * cb - sb * cd * cc,
    -sd * sb * ca + cd * cc * cb * ca - sa * cd * sc,
    -sd * sb * sa + cd * cc * cb * sa + ca * cd * sc,
    sb * sc,
    -sc * cb * ca - sa * cc,
    -sc * cb * sa + cc * ca
  ];
}, nutationMatrix = (epsMean, dpsi, deps) => {
  let epsTrue = epsMean + deps, cobm = Math.cos(epsMean), sobm = Math.sin(epsMean), cobt = Math.cos(epsTrue), sobt = Math.sin(epsTrue), cpsi = Math.cos(dpsi), spsi = Math.sin(dpsi);
  return [
    cpsi,
    -spsi * cobm,
    -spsi * sobm,
    spsi * cobt,
    cpsi * cobm * cobt + sobm * sobt,
    cpsi * sobm * cobt - cobm * sobt,
    spsi * sobt,
    cpsi * cobm * sobt - sobm * cobt,
    cpsi * sobm * sobt + cobm * cobt
  ];
}, earthRotationAngle = (jdUt1) => (((0.779057273264 + 0.00273781191135448 * (jdUt1 - 2451545)) % 1 + jdUt1 % 1) % 1 + 1) % 1, gmst = (t) => {
  let c = (t.jdTDB - 2451545) / 36525, st = 0.014506 + ((((-368e-10 * c - 29956e-9) * c - 44e-8) * c + 1.3915817) * c + 4612.156534) * c;
  return ((earthRotationAngle(t.jdUT1) * TAU + st * ASEC) % TAU + TAU) % TAU;
}, eqeqComplementary = (jdTt) => {
  let t = (jdTt - 2451545) / 36525, om = (450160.398036 + (-482890.5431 + (7.4722 + (7702e-6 - 5939e-8 * t) * t) * t) * t) * ASEC + -5 * t % 1 * TAU;
  return (264096e-8 * Math.sin(om) + 6352e-8 * Math.sin(2 * om)) * ASEC;
}, earthOrientation = (t, dpsi, deps) => {
  let epsMean = meanObliquity(t.jdTDB), M = mxm(nutationMatrix(epsMean, dpsi, deps), mxm(precession(t.jdTDB), BIAS)), gast = ((gmst(t) + dpsi * Math.cos(epsMean) + eqeqComplementary(t.jdTT)) % TAU + TAU) % TAU;
  return { M, C: mxm(rotZ(-gast), M), gast, epsMean, epsTrue: epsMean + deps, dpsi };
}, eclipticMatrix = (eo) => mxm(rotX(-eo.epsTrue), eo.M);

// packages/core/src/observe.ts
var WGS84 = { a: 6378.137, f: 1 / 298.257223563 }, E2 = WGS84.f * (2 - WGS84.f), ANGVEL = 7292115e-11, itrsOf = (g) => {
  let la = g.lat * DEG, lo = g.lon * DEG, h = g.height / 1e3, N2 = WGS84.a / Math.sqrt(1 - E2 * Math.sin(la) ** 2);
  return [
    (N2 + h) * Math.cos(la) * Math.cos(lo),
    (N2 + h) * Math.cos(la) * Math.sin(lo),
    (N2 * (1 - E2) + h) * Math.sin(la)
  ];
}, enuOf = (g) => {
  let la = g.lat * DEG, lo = g.lon * DEG;
  return {
    up: [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)],
    north: [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)],
    east: [-Math.sin(lo), Math.cos(lo), 0]
  };
}, epochAt = (src2, t) => {
  let [dpsi, deps] = nutation(src2, t.jdTDB);
  return { eo: earthOrientation(t, dpsi, deps), earth: earthSsb(src2, t.jdTDB) };
}, frameAt = (src2, t, geo, ep = epochAt(src2, t)) => {
  let { eo, earth } = ep, r = itrsOf(geo), vItrs = [-ANGVEL * r[1] * 86400, ANGVEL * r[0] * 86400, 0], obsGcrs = mtxv(eo.C, r), vGcrs = mtxv(eo.C, vItrs);
  return { t, eo, geo, obsGcrs, obsSsb: add(earth.pos, obsGcrs), obsVelSsb: add(earth.vel, vGcrs) };
}, geocentricFrame = (src2, t) => {
  let [dpsi, deps] = nutation(src2, t.jdTDB), eo = earthOrientation(t, dpsi, deps), earth = earthSsb(src2, t.jdTDB);
  return { t, eo, geo: { lat: 0, lon: 0, height: 0 }, obsGcrs: [0, 0, 0], obsSsb: earth.pos, obsVelSsb: earth.vel };
}, astrometric = (src2, f, body, lt0 = 0) => {
  let lt = lt0, v = [0, 0, 0];
  for (let i = 0; i < 10; i++) {
    v = sub(bodySsb(src2, body, f.t.jdTDB - lt), f.obsSsb);
    let lt2 = norm(v) / C_KM_PER_DAY;
    if (Math.abs(lt2 - lt) < 1e-12) {
      lt = lt2;
      break;
    }
    lt = lt2;
  }
  return { v, lt };
}, aberrate = (v, vel, lt) => {
  let c = C_KM_PER_DAY, p1mag = lt * c, vemag = norm(vel), beta = vemag / c, cosd = dot(v, vel) / (p1mag * vemag + 1e-300), gammai = Math.sqrt(1 - beta * beta), p = beta * cosd, q2 = (1 + p / (1 + gammai)) * lt;
  return scale(add(scale(v, gammai), scale(vel, q2)), 1 / (1 + p));
}, apparent = (src2, f, body, lt0 = 0) => {
  let { v, lt } = astrometric(src2, f, body, lt0), a = aberrate(v, f.obsVelSsb, lt);
  return { v: a, distanceKm: norm(a), lt };
}, topocentric = (f, v) => {
  let { up, north, east } = enuOf(f.geo), vItrs = mxv(f.eo.C, v), r = norm(v), u = dot(vItrs, up) / r, n = dot(vItrs, north) / r, e = dot(vItrs, east) / r, tod = mxv(f.eo.M, v), ra = Math.atan2(tod[1], tod[0]), dec = Math.asin(tod[2] / norm(tod)), ha = ((f.eo.gast + f.geo.lon * DEG - ra) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
  return {
    azimuth: wrap360(Math.atan2(e, n) / DEG),
    altitude: Math.asin(u) / DEG,
    rightAscension: wrap360(ra / DEG) / 15,
    declination: dec / DEG,
    hourAngle: ha / DEG / 15
  };
}, GAST_RATE = TAU * (1 + 0.00273781191135448) + 4612.156534 / 36525 * ASEC, topocentricRates = (src2, f, body, ap) => {
  let c = C_KM_PER_DAY, v = ap.v, r = norm(v), Vb = (body === "sun" ? sunSsb : moonSsb)(src2, f.t.jdTDB - ap.lt).vel, Vo = f.obsVelSsb, rel = sub(Vb, Vo), rdot = dot(v, rel) / r, Wg = mtxv(f.eo.C, [0, 0, ANGVEL * 86400]), A = cross(Wg, cross(Wg, f.obsGcrs)), adot = scale(
    add(sub(rel, scale(Vb, rdot / c)), add(scale(Vo, rdot / c), scale(A, ap.lt))),
    1 / (1 + dot(v, Vo) / (r * c))
  ), w = mxv(f.eo.C, v), wd = sub(mxv(f.eo.C, adot), cross([0, 0, GAST_RATE], w)), { up, north, east } = enuOf(f.geo), u = dot(w, up), n = dot(w, north), e = dot(w, east), du = dot(wd, up), dn = dot(wd, north), de = dot(wd, east), h2 = n * n + e * e, k = 1 / DEG / 1440;
  return {
    altitudeRate: (du * h2 - u * (n * dn + e * de)) / ((h2 + u * u) * Math.sqrt(h2)) * k,
    azimuthRate: (n * de - e * dn) / h2 * k
  };
}, ecliptic = (f, v) => {
  let e = mxv(eclipticMatrix(f.eo), v);
  return { lon: wrap360(Math.atan2(e[1], e[0]) / DEG), lat: Math.asin(e[2] / norm(e)) / DEG };
}, SUN_SD_1AU_DEG = 959.63 / 3600, MOON_RADIUS_KM = 1737.4, angularRadius = (body, distanceKm) => body === "sun" ? SUN_SD_1AU_DEG / (distanceKm / AU_KM) : Math.asin(MOON_RADIUS_KM / distanceKm) / DEG;

// packages/core/src/aim.ts
var LIT_CENTROID_K = 4 / (3 * Math.PI), AIM_DEFINITIONS = {
  center: "the centre of the disc",
  upper: "the upper limb: the disc centre moved by the topocentric angular radius towards the zenith along the local vertical, in the true sky; then refracted",
  lower: "the lower limb: the disc centre moved by the topocentric angular radius away from the zenith along the local vertical, in the true sky; then refracted",
  litCentroid: "the centroid of the Moon's illuminated area: (4r/3\u03C0)\xB7(1 \u2212 cos i) from the centre towards the bright limb (the Sun's direction from the Moon projected on the sky), i the topocentric phase angle, r the topocentric angular radius; orthographic disc, parallel sunlight; in the true sky, then refracted"
}, unit = (v) => scale(v, 1 / norm(v)), skyBasis = (m, up) => {
  let v = sub(up, scale(m, dot(up, m))), n = norm(v);
  if (n < 1e-12) return null;
  let vert = scale(v, 1 / n);
  return { vert, right: cross(m, vert) };
}, litGeometry = (moon, sun, up, radiusDeg) => {
  let m = unit(moon), sm = sub(sun, moon), cosI = dot(unit(sm), scale(m, -1)), phaseAngle = Math.acos(Math.max(-1, Math.min(1, cosI))) / DEG, d = sub(sm, scale(m, dot(sm, m))), b = skyBasis(m, up), angleFromVertical = b && norm(d) > 0 ? wrap360(Math.atan2(dot(d, b.right), dot(d, b.vert)) / DEG) : null;
  return {
    phaseAngle,
    // topocentric, degrees
    illuminatedFraction: (1 + cosI) / 2,
    // topocentric
    brightLimbAngleFromVertical: angleFromVertical,
    // degrees clockwise from the local vertical as the observer sees it
    centroidOffset: LIT_CENTROID_K * (1 - cosI) * radiusDeg,
    // degrees from the disc centre towards the bright limb
    direction: norm(d) > 0 ? unit(d) : null
    // unit vector on the sky plane towards the bright limb
  };
}, aimVector = (aim, moon, up, radiusDeg, sun) => {
  let m = unit(moon);
  if (aim === "center") return { dir: m, offset: 0, angleFromVertical: null };
  let d, rho, ang;
  if (aim === "litCentroid") {
    let g = litGeometry(moon, sun, up, radiusDeg);
    d = g.direction, rho = g.centroidOffset, ang = g.brightLimbAngleFromVertical;
  } else {
    let b = skyBasis(m, up);
    d = b ? aim === "upper" ? b.vert : scale(b.vert, -1) : null, rho = radiusDeg, ang = aim === "upper" ? 0 : 180;
  }
  if (!d || rho === 0) return { dir: m, offset: 0, angleFromVertical: ang };
  let c = Math.cos(rho * DEG), s = Math.sin(rho * DEG);
  return { dir: [m[0] * c + d[0] * s, m[1] * c + d[1] * s, m[2] * c + d[2] * s], offset: rho, angleFromVertical: ang };
};

// packages/core/src/position.ts
var PHASE_NAMES = [
  "new",
  "waxing crescent",
  "first quarter",
  "waxing gibbous",
  "full",
  "waning gibbous",
  "last quarter",
  "waning crescent"
];
var moonPhase = (src2, t) => {
  let g = geocentricFrame(src2, t), u = astrometric(src2, g, "moon").v, v = sub(add(earthSsb(src2, t.jdTDB).pos, u), bodySsb(src2, "sun", t.jdTDB)), phaseAngle = Math.acos(Math.max(-1, Math.min(1, dot(u, v) / (norm(u) * norm(v))))) / DEG, m = apparent(src2, g, "moon").v, s = apparent(src2, g, "sun").v, elongation = wrap360(ecliptic(g, m).lon - ecliptic(g, s).lon), ms = topoRaDec(g, m), ss = topoRaDec(g, s), chi = Math.atan2(
    Math.cos(ss.d) * Math.sin(ss.a - ms.a),
    Math.sin(ss.d) * Math.cos(ms.d) - Math.cos(ss.d) * Math.sin(ms.d) * Math.cos(ss.a - ms.a)
  );
  return {
    phaseAngle,
    illuminatedFraction: 0.5 * (1 + Math.cos(phaseAngle * DEG)),
    elongation,
    brightLimbAngle: wrap360(chi / DEG),
    name: PHASE_NAMES[Math.floor(wrap360(elongation + 22.5) / 45) % 8]
  };
}, topoRaDec = (f, v) => {
  let tp = topocentric(f, v);
  return { a: tp.rightAscension * 15 * DEG, d: tp.declination * DEG };
};

// packages/core/src/day.ts
var SAMPLE_MS = 3e5;
var TOL_MS = 0.1;
var solve = (f, a, b, fa, fb, tol) => {
  let side = 0, w = b - a, k = 0;
  for (; b - a > tol; ) {
    let c = a + (b - a) * (fa / (fa - fb));
    ++k === 3 && (b - a > w / 2 && (c = (a + b) / 2), w = b - a, k = 0), c > a && c < b || (c = (a + b) / 2);
    let fc = f(c);
    if (fc === 0) return c;
    fc > 0 == fa > 0 ? (a = c, fa = fc, side === 1 && (fb /= 2), side = 1) : (b = c, fb = fc, side === -1 && (fa /= 2), side = -1);
  }
  return (a + b) / 2;
}, crossings = (f, t0, t1, step) => {
  let xs = [];
  for (let x = t0; x < t1; x += step) xs.push(x);
  xs.push(t1);
  let v = xs.map(f), out = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    let a = xs[i], b = xs[i + 1], fa = v[i], fb = v[i + 1];
    if (fa > 0 != fb > 0) {
      out.push({ ms: solve(f, a, b, fa, fb, TOL_MS), rising: fa < fb });
      continue;
    }
    if (i + 2 >= xs.length) continue;
    let fm = fb, fn = v[i + 2], c = xs[i + 2];
    if (Math.abs(fm) < Math.abs(fa) && Math.abs(fm) < Math.abs(fn) && fm > 0 == fa > 0 && fn > 0 == fa > 0) {
      let sgn = fa > 0 ? 1 : -1, ext = goldenMin((x) => sgn * f(x), a, c), fe = f(ext);
      fe > 0 != fa > 0 && (out.push({ ms: solve(f, a, ext, fa, fe, TOL_MS), rising: fa < 0 }), out.push({ ms: solve(f, ext, c, fe, fn, TOL_MS), rising: fa > 0 }));
    }
  }
  return out.toSorted((p, q2) => p.ms - q2.ms);
}, goldenMin = (g, a, b) => {
  let r = (Math.sqrt(5) - 1) / 2, c = b - r * (b - a), d = a + r * (b - a), gc = g(c), gd = g(d);
  for (; b - a > TOL_MS; )
    gc < gd ? (b = d, d = c, gd = gc, c = b - r * (b - a), gc = g(c)) : (a = c, c = d, gc = gd, d = a + r * (b - a), gd = g(d));
  return (a + b) / 2;
}, looker = (src2, geo, dut1) => {
  let memo = {
    sun: /* @__PURE__ */ new Map(),
    moon: /* @__PURE__ */ new Map()
  }, epochs = /* @__PURE__ */ new Map(), lt = { sun: 0, moon: 0 };
  return (body, ms) => {
    let l = memo[body].get(ms);
    if (!l) {
      epochs.size > 8192 && (epochs.clear(), memo.sun.clear(), memo.moon.clear());
      let t = instant(ms, dut1), ep = epochs.get(ms);
      ep || (ep = epochAt(src2, t), epochs.set(ms, ep));
      let f = frameAt(src2, t, geo, ep), a = apparent(src2, f, body, lt[body]);
      lt[body] = a.lt, l = { tp: topocentric(f, a.v), dist: a.distanceKm }, memo[body].set(ms, l);
    }
    return l;
  };
}, limbPoint = (alt, az, s, r) => {
  let x = alt + s * r;
  return x > 90 ? { alt: 180 - x, az: wrap360(az + 180) } : x < -90 ? { alt: -180 - x, az: wrap360(az + 180) } : { alt: x, az };
};
var MAX_CROSSING_WINDOW_MS = 366 * 864e5;
var aimPointAt = (look, body, limb, aim) => {
  let s = limbSign(limb), enu = (l) => {
    let a = l.tp.altitude * DEG, z = l.tp.azimuth * DEG;
    return [l.dist * Math.cos(a) * Math.sin(z), l.dist * Math.cos(a) * Math.cos(z), l.dist * Math.sin(a)];
  };
  return aim === "litCentroid" ? (ms) => {
    let l = look(body, ms), x = aimVector("litCentroid", enu(l), [0, 0, 1], angularRadius(body, l.dist), enu(look("sun", ms)));
    return {
      alt: Math.asin(x.dir[2]) / DEG,
      az: wrap360(Math.atan2(x.dir[0], x.dir[1]) / DEG),
      offset: x.offset,
      angle: x.angleFromVertical
    };
  } : (ms) => {
    let l = look(body, ms);
    return { ...limbPoint(l.tp.altitude, l.tp.azimuth, s, angularRadius(body, l.dist)), offset: 0, angle: null };
  };
}, crossing = (src2, input) => {
  let look = looker(src2, input.geo, input.dut1 ?? 0), s = limbSign(input.limb), tg = input.target, body = input.body, point = aimPointAt(look, body, input.limb, input.aim), f = tg.kind === "true" ? (ms) => point(ms).alt - tg.altitude : tg.kind === "apparent" ? (() => {
    let thr2 = tg.altitude - refraction(tg.altitude, tg.temperature, tg.pressure);
    return (ms) => point(ms).alt - thr2;
  })() : (ms) => {
    let p = point(ms), A = profileAt(tg.profile, p.az);
    return p.alt - (A - refraction(A, tg.temperature, tg.pressure));
  }, thr = tg.kind === "true" ? tg.altitude : tg.kind === "apparent" ? tg.altitude - refraction(tg.altitude, tg.temperature, tg.pressure) : null;
  return { crossings: (thr === null || input.aim === "litCentroid" || s === 0 ? crossings(f, input.startMs, input.endMs, SAMPLE_MS) : (() => {
    let unfolded = (k) => (ms) => {
      let l = look(body, ms);
      return l.tp.altitude + s * angularRadius(body, l.dist) - k;
    }, near = crossings(unfolded(thr), input.startMs, input.endMs, SAMPLE_MS);
    if (s * thr < 89.5 || s * thr >= 90) return near;
    let far = crossings(unfolded(s * 180 - thr), input.startMs, input.endMs, SAMPLE_MS).map((c) => ({
      ms: c.ms,
      rising: !c.rising
    }));
    return [...near, ...far].toSorted((a, b) => a.ms - b.ms);
  })()).filter((c) => input.direction === "either" || input.direction === "rise" === c.rising).map((c) => {
    let ms = Math.round(c.ms), l = look(body, ms), fr = frameAt(src2, instant(ms, input.dut1 ?? 0), input.geo), rate = topocentricRates(src2, fr, body, apparent(src2, fr, body)).altitudeRate, aimOut = input.aim ? (() => {
      let p = point(c.ms);
      return { aimOffset: p.offset, aimAngle: p.angle };
    })() : {};
    return {
      time: isoMs(c.ms),
      direction: c.rising ? "rise" : "set",
      azimuth: l.tp.azimuth,
      altitude: l.tp.altitude,
      altitudeRate: rate,
      ...aimOut
    };
  }) };
}, azimuthCrossing = (src2, input) => {
  let look = looker(src2, input.geo, input.dut1 ?? 0), point = aimPointAt(look, input.body, input.limb, input.aim), dAz = (ms) => (point(ms).az - input.azimuth + 540) % 360 - 180;
  return { crossings: crossings(dAz, input.startMs, input.endMs, SAMPLE_MS).filter((c) => Math.abs(dAz(c.ms)) < 1).map((c) => {
    let ms = Math.round(c.ms), l = look(input.body, ms), p = point(c.ms), fr = frameAt(src2, instant(ms, input.dut1 ?? 0), input.geo), rate = topocentricRates(src2, fr, input.body, apparent(src2, fr, input.body)).altitudeRate;
    return {
      time: isoMs(c.ms),
      direction: rate >= 0 ? "rise" : "set",
      azimuth: p.az,
      altitude: l.tp.altitude,
      apparentAltitude: apparentAltitudeOf(p.alt, input.temperature, input.pressure, REFRACTION_FLOOR),
      altitudeRate: rate
    };
  }) };
}, azimuthArc = (az) => {
  if (az.length === 0) return null;
  let a = az.map((x) => wrap360(x)).toSorted((p, q2) => p - q2), gap = a[0] + 360 - a[a.length - 1], k = 0;
  for (let i = 1; i < a.length; i++)
    a[i] - a[i - 1] > gap && (gap = a[i] - a[i - 1], k = i);
  return { from: a[k], to: a[(k - 1 + a.length) % a.length], count: a.length };
}, profileAt = (p, azimuth) => {
  let n = p.az.length;
  if (n === 1) return p.el[0];
  let a = (azimuth % 360 + 360) % 360, i = 0;
  for (; i < n && p.az[i] <= a; ) i++;
  let j0 = (i - 1 + n) % n, j1 = i % n, a0 = p.az[j0], span = ((p.az[j1] - a0) % 360 + 360) % 360 || 360, d = ((a - a0) % 360 + 360) % 360;
  return p.el[j0] + (p.el[j1] - p.el[j0]) * (d / span);
}, parseProfile = (s) => {
  let pts = s.split(",").map((x) => x.trim()).filter((x) => x !== "");
  if (pts.length < 1 || pts.length > MAX_PROFILE_POINTS)
    return `horizonProfile needs 1\u2013${MAX_PROFILE_POINTS} az:el points`;
  let xy = [];
  for (let p of pts) {
    let m = /^(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)$/.exec(p);
    if (!m) return `horizonProfile point ${JSON.stringify(p)} is not az:el (degrees, e.g. 270:1.5)`;
    let az = Number(m[1]), el = Number(m[2]);
    if (!(az >= 0 && az < 360)) return `horizonProfile azimuth ${az} is outside [0, 360)`;
    if (!(el >= PROFILE_MIN_EL && el <= 89))
      return `horizonProfile elevation ${el} is outside [${PROFILE_MIN_EL.toFixed(4)}, 89] (the refraction model's floor is ${PROFILE_MIN_EL.toFixed(4)}\xB0)`;
    xy.push([az, el]);
  }
  xy.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < xy.length; i++)
    if (xy[i][0] === xy[i - 1][0]) return `horizonProfile azimuth ${xy[i][0]} appears twice`;
  return { az: xy.map((p) => p[0]), el: xy.map((p) => p[1]) };
}, MAX_PROFILE_POINTS = 360, PROFILE_MIN_EL = REFRACTION_FLOOR;

// packages/core/src/track.ts
var TRACK_MAX_SPAN_MS = 8 * 864e5;

// packages/core/src/wmm.ts
var WMM_EPOCH = 2025;
var COF = `  1  0  -29351.8       0.0       12.0        0.0
  1  1   -1410.8    4545.4        9.7      -21.5
  2  0   -2556.6       0.0      -11.6        0.0
  2  1    2951.1   -3133.6       -5.2      -27.7
  2  2    1649.3    -815.1       -8.0      -12.1
  3  0    1361.0       0.0       -1.3        0.0
  3  1   -2404.1     -56.6       -4.2        4.0
  3  2    1243.8     237.5        0.4       -0.3
  3  3     453.6    -549.5      -15.6       -4.1
  4  0     895.0       0.0       -1.6        0.0
  4  1     799.5     278.6       -2.4       -1.1
  4  2      55.7    -133.9       -6.0        4.1
  4  3    -281.1     212.0        5.6        1.6
  4  4      12.1    -375.6       -7.0       -4.4
  5  0    -233.2       0.0        0.6        0.0
  5  1     368.9      45.4        1.4       -0.5
  5  2     187.2     220.2        0.0        2.2
  5  3    -138.7    -122.9        0.6        0.4
  5  4    -142.0      43.0        2.2        1.7
  5  5      20.9     106.1        0.9        1.9
  6  0      64.4       0.0       -0.2        0.0
  6  1      63.8     -18.4       -0.4        0.3
  6  2      76.9      16.8        0.9       -1.6
  6  3    -115.7      48.8        1.2       -0.4
  6  4     -40.9     -59.8       -0.9        0.9
  6  5      14.9      10.9        0.3        0.7
  6  6     -60.7      72.7        0.9        0.9
  7  0      79.5       0.0       -0.0        0.0
  7  1     -77.0     -48.9       -0.1        0.6
  7  2      -8.8     -14.4       -0.1        0.5
  7  3      59.3      -1.0        0.5       -0.8
  7  4      15.8      23.4       -0.1        0.0
  7  5       2.5      -7.4       -0.8       -1.0
  7  6     -11.1     -25.1       -0.8        0.6
  7  7      14.2      -2.3        0.8       -0.2
  8  0      23.2       0.0       -0.1        0.0
  8  1      10.8       7.1        0.2       -0.2
  8  2     -17.5     -12.6        0.0        0.5
  8  3       2.0      11.4        0.5       -0.4
  8  4     -21.7      -9.7       -0.1        0.4
  8  5      16.9      12.7        0.3       -0.5
  8  6      15.0       0.7        0.2       -0.6
  8  7     -16.8      -5.2       -0.0        0.3
  8  8       0.9       3.9        0.2        0.2
  9  0       4.6       0.0       -0.0        0.0
  9  1       7.8     -24.8       -0.1       -0.3
  9  2       3.0      12.2        0.1        0.3
  9  3      -0.2       8.3        0.3       -0.3
  9  4      -2.5      -3.3       -0.3        0.3
  9  5     -13.1      -5.2        0.0        0.2
  9  6       2.4       7.2        0.3       -0.1
  9  7       8.6      -0.6       -0.1       -0.2
  9  8      -8.7       0.8        0.1        0.4
  9  9     -12.9      10.0       -0.1        0.1
 10  0      -1.3       0.0        0.1        0.0
 10  1      -6.4       3.3        0.0        0.0
 10  2       0.2       0.0        0.1       -0.0
 10  3       2.0       2.4        0.1       -0.2
 10  4      -1.0       5.3       -0.0        0.1
 10  5      -0.6      -9.1       -0.3       -0.1
 10  6      -0.9       0.4        0.0        0.1
 10  7       1.5      -4.2       -0.1        0.0
 10  8       0.9      -3.8       -0.1       -0.1
 10  9      -2.7       0.9       -0.0        0.2
 10 10      -3.9      -9.1       -0.0       -0.0
 11  0       2.9       0.0        0.0        0.0
 11  1      -1.5       0.0       -0.0       -0.0
 11  2      -2.5       2.9        0.0        0.1
 11  3       2.4      -0.6        0.0       -0.0
 11  4      -0.6       0.2        0.0        0.1
 11  5      -0.1       0.5       -0.1       -0.0
 11  6      -0.6      -0.3        0.0       -0.0
 11  7      -0.1      -1.2       -0.0        0.1
 11  8       1.1      -1.7       -0.1       -0.0
 11  9      -1.0      -2.9       -0.1        0.0
 11 10      -0.2      -1.8       -0.1        0.0
 11 11       2.6      -2.3       -0.1        0.0
 12  0      -2.0       0.0        0.0        0.0
 12  1      -0.2      -1.3        0.0       -0.0
 12  2       0.3       0.7       -0.0        0.0
 12  3       1.2       1.0       -0.0       -0.1
 12  4      -1.3      -1.4       -0.0        0.1
 12  5       0.6      -0.0       -0.0       -0.0
 12  6       0.6       0.6        0.1       -0.0
 12  7       0.5      -0.1       -0.0       -0.0
 12  8      -0.1       0.8        0.0        0.0
 12  9      -0.4       0.1        0.0       -0.0
 12 10      -0.2      -1.0       -0.1       -0.0
 12 11      -1.3       0.1       -0.0        0.0
 12 12      -0.7       0.2       -0.1       -0.1`, N = 12, A_WGS = 6378.137, F_WGS = 1 / 298.257223563, E22 = F_WGS * (2 - F_WGS), RE = 6371.2, idx = (n, m) => n * (n + 1) / 2 + m, G = new Float64Array(idx(N, N) + 1), H = new Float64Array(G.length), GD = new Float64Array(G.length), HD = new Float64Array(G.length);
for (let line of COF.split(`
`)) {
  let [n, m, g, h, gd, hd] = line.trim().split(/\s+/).map(Number), i = idx(n, m);
  G[i] = g, H[i] = h, GD[i] = gd, HD[i] = hd;
}
var decimalYear = (utcMs) => {
  let d = new Date(utcMs), y = d.getUTCFullYear(), y0 = Date.UTC(y, 0, 1), y1 = Date.UTC(y + 1, 0, 1);
  return y + (utcMs - y0) / (y1 - y0);
}, wmm = (latDeg, lonDeg, heightKm, year) => {
  let lat = Math.max(-89.999999, Math.min(89.999999, latDeg)) * DEG, lon = lonDeg * DEG, sinLat = Math.sin(lat), cosLat = Math.cos(lat), rc = A_WGS / Math.sqrt(1 - E22 * sinLat * sinLat), p = (rc + heightKm) * cosLat, zc = (rc * (1 - E22) + heightKm) * sinLat, r = Math.hypot(p, zc), latc = Math.asin(zc / r), x = Math.sin(latc), s = Math.cos(latc), dt = year - WMM_EPOCH, P = new Float64Array(G.length), dP = new Float64Array(G.length);
  P[0] = 1, dP[0] = 0;
  for (let n = 1; n <= N; n++)
    for (let m = 0; m <= n; m++) {
      let i = idx(n, m);
      if (n === m) {
        let k = n === 1 ? 1 : Math.sqrt((2 * n - 1) / (2 * n)), j = idx(n - 1, n - 1);
        P[i] = k * s * P[j], dP[i] = k * (s * dP[j] + x * P[j]);
      } else {
        let j = idx(n - 1, m), a = Math.sqrt(n * n - m * m), b = n >= 2 && m <= n - 2 ? Math.sqrt((n - 1) * (n - 1) - m * m) : 0, p2 = b ? P[idx(n - 2, m)] : 0, dp2 = b ? dP[idx(n - 2, m)] : 0;
        P[i] = ((2 * n - 1) * x * P[j] - b * p2) / a, dP[i] = ((2 * n - 1) * (x * dP[j] - s * P[j]) - b * dp2) / a;
      }
    }
  let X = 0, Y = 0, Z = 0, ar = RE / r, arn = ar * ar;
  for (let n = 1; n <= N; n++) {
    arn *= ar;
    let sx = 0, sy = 0, sz = 0;
    for (let m = 0; m <= n; m++) {
      let i = idx(n, m), g = G[i] + dt * GD[i], h = H[i] + dt * HD[i], cm = Math.cos(m * lon), sm = Math.sin(m * lon), t = g * cm + h * sm;
      sx += t * dP[i], sy += m * (g * sm - h * cm) * P[i], sz += t * P[i];
    }
    X += arn * sx, Y += arn * sy, Z -= (n + 1) * arn * sz;
  }
  Y /= s;
  let psi = latc - lat, cp = Math.cos(psi), sp2 = Math.sin(psi), xg = X * cp - Z * sp2, zg = X * sp2 + Z * cp, hh = Math.hypot(xg, Y);
  return {
    declination: Math.atan2(Y, xg) / DEG,
    inclination: Math.atan2(zg, hh) / DEG,
    x: xg,
    y: Y,
    z: zg,
    h: hh,
    f: Math.hypot(hh, zg)
  };
}, COMPASS_ZONES = { blackoutBelowNt: 2e3, cautionBelowNt: 6e3 }, compassZone = (hNt) => hNt < COMPASS_ZONES.blackoutBelowNt ? "blackout" : hNt < COMPASS_ZONES.cautionBelowNt ? "caution" : "ok";

// packages/core/src/magnetic.ts
var wrap3602 = (x) => {
  let w = (x % 360 + 360) % 360;
  return w === 360 ? 0 : w;
}, magneticAzimuth = (azimuthTrue, at2) => {
  let m = wmm(at2.lat, at2.lon, at2.heightEllipsoid / 1e3, decimalYear(at2.utcMs));
  return compassZone(m.h) === "blackout" ? null : wrap3602(azimuthTrue - m.declination);
}, AZIMUTH_REF_CONVENTIONS = `azimuthRef=magnetic: next to every azimuth (degrees true) is azimuthMagnetic, the same direction as a compass bearing: azimuth \u2212 declination, wrapped to [0, 360). The declination is WMM2025's (east positive) at that result's own observer (lat, lon, ellipsoid height) and own instant, as /v1/magnetic gives for the same place and time. azimuthMagnetic is null where WMM2025's compass zone is blackout (horizontal intensity H < ${COMPASS_ZONES.blackoutBelowNt} nT, around the dip poles): the declination is unreliable and a compass does not work there. WMM2025 is valid 2025.0\u20132030.0; outside it the secular variation is extrapolated (/v1/magnetic's inValidityWindow). Rates and every other field are unchanged.`, insertAfter = (o, after, key, value) => {
  let out = {};
  for (let [k, v] of Object.entries(o))
    out[k] = v, k === after && (out[key] = value);
  return out;
}, withMagnetic = (o, at2) => insertAfter(o, "azimuth", "azimuthMagnetic", magneticAzimuth(o.azimuth, at2));

// packages/core/src/context.ts
var contextAt = (src2, inc, geo, heightMsl, utcMs, o) => {
  if (inc.size === 0) return {};
  let t = instant(utcMs, o.dut1 ?? 0), out = {};
  if (inc.has("sun")) {
    let f = frameAt(src2, t, geo), tp = topocentric(f, apparent(src2, f, "sun").v);
    out.sun = {
      azimuth: tp.azimuth,
      ...o.azimuthRef === "magnetic" ? {
        azimuthMagnetic: magneticAzimuth(tp.azimuth, {
          lat: geo.lat,
          lon: geo.lon,
          heightEllipsoid: geo.height,
          utcMs
        })
      } : {},
      altitude: tp.altitude,
      apparentAltitude: apparentAltitudeOf(tp.altitude, o.temperature, o.pressure, -seaDip(heightMsl))
    };
  }
  return inc.has("phase") && (out.phase = moonPhase(src2, t)), out;
}, CONTEXT_CONVENTIONS = "include=sun adds sun {azimuth, altitude (true), apparentAltitude (refracted down to the sea horizon at the eye's height, else null)} seen from that point at that instant; include=phase adds the Moon's geocentric phase {phaseAngle, illuminatedFraction, elongation, brightLimbAngle, name}, as /v1/position.";

// packages/core/src/sky.ts
var azimuthRefOut = (o) => o.azimuthRef === "magnetic" ? { azimuthRef: AZIMUTH_REF_CONVENTIONS } : {}, geoOf = (o) => {
  let h = observerHeights(o.lat, o.lon, o.height, o.heightRef);
  return { h, geo: { lat: o.lat, lon: o.lon, height: h.heightEllipsoid } };
}, observerOut = (o, h) => ({
  lat: o.lat,
  lon: o.lon,
  height: h.heightEllipsoid,
  heightEllipsoid: h.heightEllipsoid,
  heightMsl: h.heightMsl,
  geoidUndulation: h.geoidUndulation,
  heightRef: h.heightRef
}), geoidOut = { model: GEOID.model, source: GEOID.source, interpolationErrorM: GEOID.interpolationErrorM };
var REFRACTION_MODEL = "R(a) = 34\u2032\xB7(P/1010)\xB7(283/(273 + T))\xB7cot(a + 7.31/(a + 4.4))/cot(7.31/4.4) for apparent altitude a (degrees) in [\u22121.6963\xB0, 89.9\xB0], 0 above: Bennett's (1982) shape normalised to the almanac's 34\u2032 at the horizon (10 \xB0C, 1010 hPa). The same function for /v1/position, /v1/day, /v1/crossing and /v1/alignment.";
var horizonOut = (hz) => hz.kind === "profile" ? {
  kind: "profile",
  altitude: null,
  dip: null,
  terrestrialRefractionK: K_TERRESTRIAL,
  profile: hz.profile.az.map((a, i) => ({ azimuth: a, elevation: hz.profile.el[i] }))
} : { kind: hz.kind, altitude: hz.altitude, dip: hz.dip, terrestrialRefractionK: K_TERRESTRIAL, profile: null }, floorError = (what, H2, hMsl) => `${what} is at ${H2.toFixed(4)}\xB0 (sea-horizon dip from ${hMsl.toFixed(0)} m above sea level), below the refraction model's floor ${REFRACTION_FLOOR.toFixed(4)}\xB0: pass horizon=geometric, horizon=<degrees \u2265 ${REFRACTION_FLOOR.toFixed(4)}> or a horizonProfile`;
var COMPACT_PRECISION = "compact: time to the nearest second; angles to 0.001\xB0; altitudeRate to 0.00001\xB0/min; illuminatedFraction to 0.0001", r3 = (x) => +x.toFixed(3), r4 = (x) => +x.toFixed(4), r5 = (x) => +x.toFixed(5), secondIso = (iso) => new Date(Math.round(Date.parse(iso) / 1e3) * 1e3).toISOString().replace(".000Z", "Z"), compactCrossing = (c) => ({
  ...c,
  time: secondIso(c.time),
  azimuth: r3(c.azimuth) % 360,
  ...c.azimuthMagnetic !== void 0 ? { azimuthMagnetic: c.azimuthMagnetic === null ? null : r3(c.azimuthMagnetic) % 360 } : {},
  altitude: r3(c.altitude),
  altitudeRate: r5(c.altitudeRate),
  ...c.apparentAltitude !== void 0 ? { apparentAltitude: c.apparentAltitude === null ? null : r3(c.apparentAltitude) } : {},
  ...c.aimOffset !== void 0 ? { aimOffset: r3(c.aimOffset) } : {},
  ...c.aimAngle !== void 0 ? { aimAngle: c.aimAngle === null ? null : r3(c.aimAngle) % 360 } : {},
  ...c.sun ? {
    sun: {
      ...c.sun,
      azimuth: r3(c.sun.azimuth) % 360,
      ...c.sun.azimuthMagnetic !== void 0 ? { azimuthMagnetic: c.sun.azimuthMagnetic === null ? null : r3(c.sun.azimuthMagnetic) % 360 } : {},
      altitude: r3(c.sun.altitude),
      apparentAltitude: c.sun.apparentAltitude === null ? null : r3(c.sun.apparentAltitude)
    }
  } : {},
  ...c.phase ? {
    phase: {
      ...c.phase,
      phaseAngle: r3(c.phase.phaseAngle),
      illuminatedFraction: r4(c.phase.illuminatedFraction),
      elongation: r3(c.phase.elongation),
      brightLimbAngle: r3(c.phase.brightLimbAngle) % 360
    }
  } : {}
});
var crossingRequest = (src2, q2) => {
  if (q2.aim === "litCentroid" && q2.body !== "moon")
    return {
      error: "aim=litCentroid is the Moon's lit-area centroid: it needs body=moon (for the Sun use center, upper or lower)"
    };
  let { h, geo } = geoOf(q2), T2 = q2.temperature ?? T_DEFAULT, P = q2.pressure ?? P_DEFAULT, limb = q2.aim === void 0 || q2.aim === "litCentroid" ? "center" : q2.aim;
  if ([q2.altitude, q2.horizonProfile, q2.azimuth].filter((x) => x !== void 0).length !== 1)
    return {
      error: "give the altitude to cross (altitude, degrees), a skyline (horizonProfile) or an azimuth (azimuth, degrees true): exactly one"
    };
  if (q2.azimuth !== void 0) return azimuthCrossingRequest(src2, q2, limb);
  if (q2.horizon !== void 0)
    return { error: "horizon goes with azimuth (keep the instants above it); for altitude crossings give altitude" };
  let target, profile;
  if (q2.horizonProfile !== void 0) {
    if (q2.altitudeType !== void 0)
      return { error: "altitudeType goes with altitude; a horizonProfile is always apparent (drop altitudeType)" };
    let p = parseProfile(q2.horizonProfile);
    if (typeof p == "string") return { error: p };
    profile = p, target = { kind: "profile", profile: p, temperature: T2, pressure: P };
  } else if ((q2.altitudeType ?? "true") === "apparent") {
    if (q2.altitude < REFRACTION_FLOOR || q2.altitude > REFRACTION_CEIL)
      return {
        error: `an apparent altitude must lie in [${REFRACTION_FLOOR.toFixed(4)}, ${REFRACTION_CEIL}]\xB0 (the refraction model's range)`
      };
    target = { kind: "apparent", altitude: q2.altitude, temperature: T2, pressure: P };
  } else target = { kind: "true", altitude: q2.altitude };
  let r = crossing(src2, {
    startMs: q2.startMs,
    endMs: q2.endMs,
    geo,
    dut1: q2.dut1,
    body: q2.body,
    limb,
    direction: q2.direction ?? "either",
    target,
    ...q2.aim === "litCentroid" ? { aim: "litCentroid" } : {}
  });
  return {
    ok: crossingOut(q2, h, decorate(src2, q2, h, geo, T2, P, r), target, limb, profile, T2, P)
  };
}, decorate = (src2, q2, h, geo, T2, P, r) => {
  let inc = q2.include ?? /* @__PURE__ */ new Set(), withCtx = inc.size === 0 ? r : {
    crossings: r.crossings.map((c) => ({
      ...c,
      ...contextAt(src2, inc, geo, h.heightMsl, Date.parse(c.time), {
        dut1: q2.dut1,
        temperature: T2,
        pressure: P,
        azimuthRef: q2.azimuthRef
      })
    }))
  }, withMag = q2.azimuthRef === "magnetic" ? {
    crossings: withCtx.crossings.map(
      (c) => withMagnetic(c, { lat: q2.lat, lon: q2.lon, heightEllipsoid: h.heightEllipsoid, utcMs: Date.parse(c.time) })
    )
  } : withCtx;
  return q2.precision === "compact" ? { crossings: withMag.crossings.map(compactCrossing) } : withMag;
}, azimuthCrossingRequest = (src2, q2, limb) => {
  let A = q2.azimuth;
  if (q2.altitudeType !== void 0)
    return {
      error: "altitudeType goes with altitude; with azimuth every row gives true and apparent altitude"
    };
  let { h, geo } = geoOf(q2), T2 = q2.temperature ?? T_DEFAULT, P = q2.pressure ?? P_DEFAULT, hz = q2.horizon === void 0 ? null : horizonOf(q2.horizon, h.heightMsl);
  if (hz && hz.altitude < REFRACTION_FLOOR)
    return { error: floorError("the horizon", hz.altitude, h.heightMsl) };
  let litC = q2.aim === "litCentroid" ? { aim: "litCentroid" } : {}, all = azimuthCrossing(src2, {
    startMs: q2.startMs,
    endMs: q2.endMs,
    geo,
    dut1: q2.dut1,
    body: q2.body,
    limb,
    azimuth: A,
    temperature: T2,
    pressure: P,
    ...litC
  }).crossings, dir2 = q2.direction ?? "either", kept = all.filter(
    (c) => (dir2 === "either" || c.direction === dir2) && (hz === null || c.apparentAltitude !== null && c.apparentAltitude >= hz.altitude)
  ), range = hz === null ? null : (() => {
    let rs = crossing(src2, {
      startMs: q2.startMs,
      endMs: q2.endMs,
      geo,
      dut1: q2.dut1,
      body: q2.body,
      limb,
      direction: "either",
      target: { kind: "apparent", altitude: hz.altitude, temperature: T2, pressure: P },
      ...litC
    }).crossings;
    return {
      horizon: hz.altitude,
      rise: azimuthArc(rs.filter((c) => c.direction === "rise").map((c) => c.azimuth)),
      set: azimuthArc(rs.filter((c) => c.direction === "set").map((c) => c.azimuth))
    };
  })(), what = q2.aim === "litCentroid" ? "lit-area centroid" : limb === "center" ? "centre" : `${limb} limb`;
  return {
    ok: {
      body: q2.body,
      start: isoMs(q2.startMs),
      end: isoMs(q2.endMs),
      observer: observerOut(q2, h),
      crossings: decorate(src2, q2, h, geo, T2, P, { crossings: kept }).crossings,
      ...range ? { azimuthRange: range } : {},
      conventions: {
        definition: `the ${what} on azimuth ${A}\xB0 true (limbs along the vertical share the centre's azimuth): every instant in the window${hz ? `, kept when the ${what}'s apparent altitude \u2265 the horizon (${hz.altitude}\xB0)` : ""}. direction: rise if the body's true altitude is increasing there, set if decreasing. apparentAltitude: the ${what}'s, null below the refraction model's floor.${range ? " azimuthRange: the smallest arcs (clockwise from \u2192 to) holding every rise and every set azimuth of the same point over the same horizon in the window; null when it never rises (sets) in it." : ""}`,
        aim: { point: q2.aim ?? "center", definition: AIM_DEFINITIONS[q2.aim ?? "center"] },
        altitudeType: "azimuth",
        trueLimbAltitude: null,
        refraction: { model: REFRACTION_MODEL, temperatureC: T2, pressureHpa: P },
        horizon: hz ? horizonOut(hz) : null,
        geoid: geoidOut,
        ...q2.include && q2.include.size ? { include: CONTEXT_CONVENTIONS } : {},
        ...q2.precision === "compact" ? { precision: COMPACT_PRECISION } : {},
        ...azimuthRefOut(q2)
      }
    }
  };
}, crossingOut = (q2, h, r, target, limb, profile, T2, P) => {
  let what = q2.aim === "litCentroid" ? "lit-area centroid" : limb === "center" ? "centre" : `${limb} limb`, trueLimb = target.kind === "true" ? target.altitude : target.kind === "apparent" ? target.altitude - refraction(target.altitude, T2, P) : null;
  return {
    body: q2.body,
    start: isoMs(q2.startMs),
    end: isoMs(q2.endMs),
    observer: observerOut(q2, h),
    crossings: r.crossings,
    conventions: {
      definition: target.kind === "true" ? `the ${what}'s true (vacuum) altitude = ${target.altitude}\xB0` : target.kind === "apparent" ? `the ${what}'s apparent altitude = ${target.altitude}\xB0 (the one refraction model, as /v1/position and /v1/day)` : `the ${what}'s apparent altitude = the horizon profile's elevation at the body's azimuth (the one refraction model, as /v1/position and /v1/day)`,
      aim: { point: q2.aim ?? "center", definition: AIM_DEFINITIONS[q2.aim ?? "center"] },
      altitudeType: target.kind,
      trueLimbAltitude: trueLimb,
      refraction: target.kind === "true" ? null : { model: REFRACTION_MODEL, temperatureC: T2, pressureHpa: P },
      horizon: profile ? horizonOut({ kind: "profile", profile }) : null,
      geoid: geoidOut,
      ...q2.include && q2.include.size ? { include: CONTEXT_CONVENTIONS } : {},
      ...q2.precision === "compact" ? { precision: COMPACT_PRECISION } : {},
      ...azimuthRefOut(q2)
    }
  };
};

// ../../.../bench2.ts
var bundledGeoidBand = (b) => new Uint8Array(readFileSync(`geoid/${b}.bin`)), bands = 0;
setGeoidSource((b) => (bands++, process.stderr.write(`geoid band ${b}
`), bundledGeoidBand(b)));
var dir = process.argv[2] ?? "blocks", reads = 0, cache = /* @__PURE__ */ new Map(), src = (i) => {
  reads++;
  let b = cache.get(i);
  if (!b) {
    let x = readFileSync(`${dir}/${i}.bin`);
    b = x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength), cache.set(i, b);
  }
  return b;
}, S = Date.parse("2026-11-21T00:00:00Z"), DAY = 864e5, q = { lat: 40.7, lon: -74, body: "moon", altitude: 0, altitudeType: "apparent", aim: "upper" }, which = (process.argv[3] ?? "30,366").split(",").map(Number);
for (let days of which) {
  let t0 = performance.now(), c0 = process.cpuUsage(), r = crossingRequest(src, { ...q, startMs: S, endMs: S + days * DAY }), c = process.cpuUsage(c0), t = performance.now() - t0, n = "ok" in r ? r.ok.crossings.length : -1;
  console.log(JSON.stringify({ days, crossings: n, wallMs: +t.toFixed(1), cpuUserMs: +(c.user / 1e3).toFixed(1), cpuSysMs: +(c.system / 1e3).toFixed(1), blockReads: reads }));
}
