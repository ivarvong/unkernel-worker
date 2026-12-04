// run3.mjs EXE [args...] : minimal Linux/aarch64 syscall host for position-independent translated modules (aot3).
// The real musl ld.so (translated) loads and relocates the program and its libraries; the host only maps the exe + ld.so
// (like the kernel's binfmt_elf), serves files from ./root read-only, and instantiates one wasm module per mapped ELF
// at the base where ld.so mmapped it. Cross-module jumps go through xcall(pc) -> module owning pc.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.join(HERE, 'root'), WASM = path.join(HERE, process.env.WASMDIR || 'wasm');
const BENCH = process.env.BENCH || path.join(HERE, 'bench');
const H = (p) => (p === '/bench' || p.startsWith('/bench/')) ? BENCH + p.slice(6) : ROOT + p; // /bench overlay (host dir)
const TRACE = +(process.env.TRACE || 0);
const PAGE = 4096;
const ARENA = +(process.env.ARENA || 1024); // MiB of flat guest space (model A); 32 = masked 0x01ffffff arena
const mem = new WebAssembly.Memory({ initial: ARENA * 16, maximum: ARENA * 16 });
const L = ARENA === 32 ? { MMAP_LO: 0x00900000, MMAP_END: 0x01e00000, LD_BASE: 0x01e00000, STACK_TOP: 0x02000000, BRKMAX: 4 << 20 }
  : { MMAP_LO: 0x08000000, MMAP_END: 0x3d000000, LD_BASE: 0x3e000000, STACK_TOP: 0x3ff00000, BRKMAX: 64 << 20 };
const HOT = []; const OPENED = new Set(); let peakMmap = 0;
const M8 = new Uint8Array(mem.buffer), MV = new DataView(mem.buffer);
const G = () => new WebAssembly.Global({ value: 'i64', mutable: true }, 0n);
const r = {}; for (let k = 0; k < 31; k++) r['x' + k] = G(); r.sp = G();
for (let k = 0; k < 32; k++) { r['vl' + k] = G(); r['vh' + k] = G(); }
r.tpidr = G(); r.nzcv = new WebAssembly.Global({ value: 'i32', mutable: true }, 0); r.ljval = G(); r.lj = new WebAssembly.Tag({ parameters: ['i64'] });
const X = (k) => r['x' + k].value, setX = (k, v) => { r['x' + k].value = BigInt.asIntN(64, BigInt(v)); };
const stats = { syscalls: {}, modules: [], xcalls: 0, t0: performance.now() };
// ---------- address space: bump allocator (munmap is a no-op)
let mmapNext = L.MMAP_LO; const STACK_TOP = L.STACK_TOP;
// first-fit free list over [0x08000000, MMAP_END); munmap returns ranges (the old bump allocator never freed and ran into ld.so at 0x30000000)
const MMAP_END = L.MMAP_END, LD_BASE = L.LD_BASE; const free_ = []; // sorted [{a, n}]
const pg = (n) => Math.ceil(n / PAGE) * PAGE;
function alloc(len) {
  const n = pg(len);
  for (let i = 0; i < free_.length; i++) { const f = free_[i]; if (f.n >= n) { const a = f.a; f.a += n; f.n -= n; if (!f.n) free_.splice(i, 1); return a; } }
  const a = mmapNext; mmapNext += n; if (mmapNext > MMAP_END) throw new Error('out of guest memory'); peakMmap = Math.max(peakMmap, mmapNext); return a;
}
function unmap(a, len) {
  const n = pg(len); if (a < L.MMAP_LO || a + n > mmapNext) return;
  let i = 0; while (i < free_.length && free_[i].a < a) i++;
  free_.splice(i, 0, { a, n });
  for (let k = Math.max(0, i - 1); k < free_.length - 1;) { const x = free_[k], y = free_[k + 1]; if (x.a + x.n >= y.a) { x.n = Math.max(x.n, y.a + y.n - x.a); free_.splice(k + 1, 1); } else k++; }
  const last = free_[free_.length - 1]; if (last && last.a + last.n === mmapNext) { mmapNext = last.a; free_.pop(); }
}
// ---------- ELF helpers
function elfInfo(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const phoff = Number(dv.getBigUint64(0x20, true)), shoff = Number(dv.getBigUint64(0x28, true));
  const phnum = dv.getUint16(0x38, true), shnum = dv.getUint16(0x3c, true), entry = Number(dv.getBigUint64(0x18, true));
  const ph = []; for (let k = 0; k < phnum; k++) { const o = phoff + 56 * k; ph.push({ type: dv.getUint32(o, true), flags: dv.getUint32(o + 4, true), off: Number(dv.getBigUint64(o + 8, true)), va: Number(dv.getBigUint64(o + 16, true)), fsz: Number(dv.getBigUint64(o + 32, true)), msz: Number(dv.getBigUint64(o + 40, true)) }); }
  const xs = []; for (let k = 0; k < shnum; k++) { const o = shoff + 64 * k; const type = dv.getUint32(o + 4, true), flags = Number(dv.getBigUint64(o + 8, true)), addr = Number(dv.getBigUint64(o + 16, true)), size = Number(dv.getBigUint64(o + 32, true)); if (type === 1 && (flags & 4)) xs.push({ addr, size }); }
  xs.sort((a, b) => a.addr - b.addr);
  const tbase = xs[0].addr, tsize = xs[xs.length - 1].addr + xs[xs.length - 1].size - tbase;
  const span = Math.max(...ph.filter(p => p.type === 1).map(p => p.va + p.msz));
  return { ph, phoff, phnum, entry, tbase, tsize, span };
}
// ---------- modules: one per mapped ELF image
const maps = []; // {lo, hi, rel, base, info, inst}
function wasmName(rel) { return path.join(WASM, rel.replace(/^\//, '').replace(/\//g, '_') + '.wasm'); }
function addMapping(rel, base, info) { maps.push({ lo: base + info.tbase, hi: base + info.tbase + info.tsize, rel, base, info, inst: null }); if (TRACE) console.error(`[map] ${rel} @0x${base.toString(16)}`); }
// shared funcref table + global page map (guest page -> pmap - text_lo of the owning module) for wasm-only cross-module jumps
const tbl = new WebAssembly.Table({ element: 'anyfunc', initial: 1 }); let GMAP = 0; const I32 = new Int32Array(mem.buffer);
function instOf(mp) {
  if (mp.inst) return mp.inst;
  const t = performance.now();
  const mod = new WebAssembly.Module(fs.readFileSync(wasmName(mp.rel)));
  const pmap = alloc(mp.info.tsize), imap = alloc(mp.info.tsize);
  const m = { base: new WebAssembly.Global({ value: 'i64' }, BigInt(mp.base)), pmap: new WebAssembly.Global({ value: 'i32' }, pmap), imap: new WebAssembly.Global({ value: 'i32' }, imap) };
  const nfx = WebAssembly.Module.exports(mod).map(e => /^nf(\d+)$/.exec(e.name)).find(Boolean);
  if (WebAssembly.Module.imports(mod).some(i => i.name === 'hotb')) { { const hb = alloc((mp.info.tsize >>> 2) + 1); M8.fill(0, hb, hb + (mp.info.tsize >>> 2) + 1); m.hotb = new WebAssembly.Global({ value: 'i32' }, hb); } HOT.push({ rel: mp.rel, at: m.hotb.value, n: mp.info.tsize >>> 2 }); }
  if (nfx) { if (!GMAP) GMAP = alloc((ARENA << 20) >>> 10); m.toff = new WebAssembly.Global({ value: 'i32' }, tbl.length); m.gmap = new WebAssembly.Global({ value: 'i32' }, GMAP); tbl.grow(+nfx[1]); }
  mp.inst = new WebAssembly.Instance(mod, { env, r, m });
  mp.inst.exports.init();
  if (nfx && !process.env.NOGMAP) { const e = (pmap - mp.lo) | 0; if (!e) throw new Error('gmap entry 0'); for (let p = mp.lo >>> 12; p <= (mp.hi - 1) >>> 12; p++) I32[(GMAP >>> 2) + p] = e; }
  stats.modules.push({ rel: mp.rel, base: '0x' + mp.base.toString(16), ms: +(performance.now() - t).toFixed(1) });
  return mp.inst;
}
function findMap(pc) { for (const mp of maps) if (pc >= mp.lo && pc < mp.hi) return mp; return null; }
const XPROF = process.env.XPROF ? new Map() : null;
function xcall(pc) {
  stats.xcalls++; const p = Number(BigInt.asUintN(64, pc)); const mp = findMap(p);
  if (XPROF) { const c = findMap(Number(BigInt.asUintN(64, r.x30.value))); const k = p + '|' + (c ? c.rel : '?'); XPROF.set(k, (XPROF.get(k) || 0) + 1); }
  if (!mp) throw new Error(`xcall: no module for pc 0x${p.toString(16)} (x30=0x${X(30).toString(16)})`);
  instOf(mp).exports.dispatch(BigInt(p));
}
class Exit { constructor(c) { this.code = c; } }
function where(pc) { const mp = findMap(pc); return mp ? `${mp.rel}+0x${(pc - mp.base).toString(16)}` : '?'; }
const env = {
  mem, tbl, preempt() {}, cntvct: () => BigInt(Math.round(performance.now() * 1e6)), xcall,
  untr(pc) { const p = Number(pc); throw new Error(`untranslated pc 0x${p.toString(16)} = ${where(p)}`); },
  fault(a) { throw new Error('fault 0x' + a.toString(16)); },
  svc() { const n = Number(X(8)); stats.syscalls[n] = (stats.syscalls[n] || 0) + 1; const v = sys(n); if (TRACE > 1) console.error(`[sys ${n}] -> ${v}`); setX(0, v); },
};
// ---------- files
const fds = new Map(); let nextFd = 3;
const str = (a) => { let e = a; while (M8[e]) e++; return Buffer.from(M8.subarray(a, e)).toString(); };
function resolve(p, follow = true, depth = 0) { // guest path -> host path under ROOT, symlinks re-rooted
  if (depth > 20) return null;
  const parts = p.split('/').filter(Boolean); let cur = '';
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i]; if (s === '.') continue; if (s === '..') { cur = cur.split('/').slice(0, -1).join('/'); continue; }
    const nx = cur + '/' + s; let st;
    try { st = fs.lstatSync(H(nx)); } catch { return null; }
    if (st.isSymbolicLink() && (follow || i < parts.length - 1)) {
      const t = fs.readlinkSync(H(nx)); const rest = parts.slice(i + 1).join('/');
      return resolve((t.startsWith('/') ? t : cur + '/' + t) + (rest ? '/' + rest : ''), follow, depth + 1);
    }
    cur = nx;
  }
  return cur || '/';
}
function guestPath(dirfd, p) { if (p.startsWith('/')) return p; const base = dirfd === -100 || dirfd === 4294967196 ? cwd : (fds.get(dirfd)?.gpath || '/'); return base.replace(/\/$/, '') + '/' + p; }
let cwd = '/';
function writeStat(a, st, gp) {
  M8.fill(0, a, a + 128);
  MV.setBigUint64(a, 1n, true); MV.setBigUint64(a + 8, BigInt(st.ino), true);
  const mode = (st.isDirectory() ? 0o040000 : st.isSymbolicLink() ? 0o120000 : 0o100000) | (st.mode & 0o7777);
  MV.setUint32(a + 16, mode, true); MV.setUint32(a + 20, 1, true); MV.setBigInt64(a + 48, BigInt(st.size), true);
  MV.setInt32(a + 56, 4096, true); MV.setBigInt64(a + 64, BigInt(Math.ceil(st.size / 512)), true);
  const s = BigInt(Math.floor(st.mtimeMs / 1000)); MV.setBigInt64(a + 72, s, true); MV.setBigInt64(a + 88, s, true); MV.setBigInt64(a + 104, s, true);
}
const ENOENT = -2, EBADF = -9, ENOMEM = -12, EINVAL = -22, ENOTTY = -25, ENOSYS = -38, ESPIPE = -29, ENOTDIR = -20;
let brkStart = 0, brkCur = 0;
const out = { 1: [], 2: [] };
function sys(n) {
  const a = [0, 1, 2, 3, 4, 5].map(k => X(k));
  const ai = (k) => Number(BigInt.asIntN(32, a[k])), an = (k) => Number(BigInt.asUintN(64, a[k]));
  switch (n) {
    case 56: { // openat
      const gp = guestPath(ai(0), str(an(1))); if (gp === '/dev/null') { const fd = nextFd++; fds.set(fd, { hp: '/', gpath: gp, pos: 0, dir: false, data: Buffer.alloc(0), null: true }); return fd; }
      const hp = resolve(gp); if (hp !== null) OPENED.add(gp); if (TRACE) console.error(`[open] ${gp} -> ${hp}`);
      if (hp === null) return ENOENT;
      const st = fs.statSync(H(hp)); const fd = nextFd++;
      fds.set(fd, { hp, gpath: gp, pos: 0, dir: st.isDirectory(), data: st.isDirectory() ? null : fs.readFileSync(H(hp)), ents: null });
      return fd;
    }
    case 57: fds.delete(ai(0)); return 0;
    case 63: case 67: { // read / pread64
      const fd = ai(0); if (fd === 0) return 0; const f = fds.get(fd); if (!f || f.dir) return EBADF;
      const pos = n === 67 ? an(3) : f.pos; const len = Math.min(an(2), Math.max(0, f.data.length - pos));
      M8.set(f.data.subarray(pos, pos + len), an(1)); if (n === 63) f.pos += len; return len;
    }
    case 65: { // readv
      const f = fds.get(ai(0)); if (!f) return ai(0) === 0 ? 0 : EBADF; let tot = 0;
      for (let i = 0; i < an(2); i++) { const b = Number(MV.getBigUint64(an(1) + 16 * i, true)), l = Number(MV.getBigUint64(an(1) + 16 * i + 8, true)); const len = Math.min(l, f.data.length - f.pos); M8.set(f.data.subarray(f.pos, f.pos + len), b); f.pos += len; tot += len; if (len < l) break; }
      return tot;
    }
    case 64: { const fd = ai(0); if (fd > 2) return fds.get(fd)?.null ? an(2) : EBADF; const b = Buffer.from(M8.slice(an(1), an(1) + an(2))); (fd === 2 ? process.stderr : process.stdout).write(b); return an(2); }
    case 66: { const fd = ai(0); let tot = 0; for (let i = 0; i < an(2); i++) { const b = Number(MV.getBigUint64(an(1) + 16 * i, true)), l = Number(MV.getBigUint64(an(1) + 16 * i + 8, true)); (fd === 2 ? process.stderr : process.stdout).write(Buffer.from(M8.slice(b, b + l))); tot += l; } return tot; }
    case 62: { const f = fds.get(ai(0)); if (!f || f.dir) return ESPIPE; const off = Number(BigInt.asIntN(64, a[1])); f.pos = ai(2) === 0 ? off : ai(2) === 1 ? f.pos + off : f.data.length + off; return f.pos; }
    case 79: { // newfstatat
      const fl = ai(3); let hp;
      const p = str(an(1));
      if (p === '' && (fl & 0x1000)) { const f = fds.get(ai(0)); if (!f) return EBADF; hp = f.hp; } else { hp = resolve(guestPath(ai(0), p), !(fl & 0x100)); if (hp === null) return ENOENT; }
      writeStat(an(2), fs.lstatSync(H(hp))); return 0;
    }
    case 80: { const f = fds.get(ai(0)); if (!f) { if (ai(0) <= 2) { M8.fill(0, an(1), an(1) + 128); MV.setUint32(an(1) + 16, 0o020666, true); return 0; } return EBADF; } writeStat(an(1), fs.statSync(H(f.hp))); return 0; }
    case 48: case 439: { const hp = resolve(guestPath(ai(0), str(an(1)))); return hp === null ? ENOENT : 0; }
    case 78: return EINVAL; // readlinkat
    case 61: { // getdents64
      const f = fds.get(ai(0)); if (!f || !f.dir) return ENOTDIR;
      if (!f.ents) f.ents = ['.', '..', ...fs.readdirSync(H(f.hp))];
      let o = an(1), lim = an(1) + an(2);
      while (f.pos < f.ents.length) {
        const nm = Buffer.from(f.ents[f.pos] + '\0'); const rl = (19 + nm.length + 7) & ~7; if (o + rl > lim) break;
        let ty = 0; try { const s = fs.lstatSync(H(f.hp + '/' + f.ents[f.pos])); ty = s.isDirectory() ? 4 : s.isSymbolicLink() ? 10 : 8; } catch {}
        MV.setBigUint64(o, BigInt(f.pos + 1), true); MV.setBigInt64(o + 8, BigInt(f.pos + 1), true); MV.setUint16(o + 16, rl, true); M8[o + 18] = ty; M8.set(nm, o + 19);
        o += rl; f.pos++;
      }
      return o - an(1);
    }
    case 222: { // mmap(addr, len, prot, flags, fd, off)
      const len = an(1), flags = ai(3), fd = ai(4), off = an(5); const fixed = flags & 0x10;
      const addr = fixed ? an(0) : alloc(len);
      if (!(flags & 0x20)) { // file-backed
        const f = fds.get(fd); if (!f) return EBADF;
        M8.fill(0, addr, addr + Math.ceil(len / PAGE) * PAGE); M8.set(f.data.subarray(off, Math.min(off + len, f.data.length)), addr);
        if (!fixed && off === 0 && f.data[0] === 0x7f && f.data[1] === 0x45) { const info = elfInfo(f.data); if (!maps.some(m => m.base === addr)) addMapping(f.hp, addr, info); }
      } else M8.fill(0, addr, addr + len);
      if (TRACE) console.error(`[mmap] 0x${addr.toString(16)} len=0x${len.toString(16)} fd=${fd} off=0x${off.toString(16)} fixed=${!!fixed}`);
      return addr;
    }
    case 215: if (TRACE) console.error(`[munmap] 0x${an(0).toString(16)} len=0x${an(1).toString(16)}`); unmap(an(0), an(1)); return 0; // munmap
    case 226: case 233: return 0; // mprotect, madvise
    case 216: return ENOMEM; // mremap
    case 214: { const want = an(0); if (want > brkCur && want < brkStart + L.BRKMAX) { M8.fill(0, brkCur, want); brkCur = want; } return brkCur; }
    case 96: return 1; case 99: return 0; case 134: case 135: return 0; case 132: return 0;
    case 29: return ENOTTY; case 25: return 0; case 98: return 0;
    case 160: { const u = an(0); M8.fill(0, u, u + 390); ['Linux', 'unkernel', '6.1.0', '#1', 'aarch64', ''].forEach((s, i) => M8.set(Buffer.from(s), u + 65 * i)); return 0; }
    case 172: case 178: return 1; case 173: return 0; case 174: case 175: case 176: case 177: return 0;
    case 113: { const t = process.hrtime.bigint(); MV.setBigInt64(an(1), t / 1000000000n, true); MV.setBigInt64(an(1) + 8, t % 1000000000n, true); return 0; }
    case 278: { M8.set(crypto.randomBytes(an(1)), an(0)); return an(1); }
    case 261: { if (an(3)) { MV.setBigUint64(an(3), 8n << 20n, true); MV.setBigUint64(an(3) + 8, -1n, true); } return 0; }
    case 17: { M8.set(Buffer.from(cwd + '\0'), an(0)); return an(0); }
    case 93: case 94: throw new Exit(ai(0));
    case 123: return ENOSYS; case 131: case 129: return 0;
    case 291: return ENOSYS; // statx -> musl falls back
    default: if (TRACE) console.error('[sys] unimplemented ' + n); stats.syscalls['ENOSYS_' + n] = (stats.syscalls['ENOSYS_' + n] || 0) + 1; return ENOSYS;
  }
}
// ---------- exec: map exe + interpreter like binfmt_elf
const [exeG, ...args] = process.argv.slice(2);
const exeH = resolve(exeG); const exe = fs.readFileSync(H(exeH)); const ei = elfInfo(exe);
function mapImage(buf, info, base) { for (const p of info.ph) if (p.type === 1) { M8.set(buf.subarray(p.off, p.off + p.fsz), base + p.va); M8.fill(0, base + p.va + p.fsz, base + p.va + p.msz); } }
const interpPh = ei.ph.find(p => p.type === 3);
const EXE_BASE = 0x00400000; mapImage(exe, ei, EXE_BASE); addMapping(exeH, EXE_BASE, ei);
brkStart = brkCur = Math.ceil((EXE_BASE + ei.span) / PAGE) * PAGE + PAGE; if (brkStart + L.BRKMAX > L.MMAP_LO) throw new Error('brk overlaps mmap');
let entry = EXE_BASE + ei.entry, ldBase = 0;
if (interpPh) {
  const ip = exe.subarray(interpPh.off, interpPh.off + interpPh.fsz - 1).toString(); const ih = resolve(ip); const ld = fs.readFileSync(H(ih)); const li = elfInfo(ld);
  ldBase = LD_BASE; mapImage(ld, li, ldBase); addMapping(ih, ldBase, li); entry = ldBase + li.entry;
}
// stack: argc argv envp auxv
let sp = STACK_TOP - 65536; const gargs = [exeG, ...args]; const env_ = ['PATH=/usr/bin:/bin', 'HOME=/root', 'LANG=C.UTF-8', ...(process.env.GUESTENV ? process.env.GUESTENV.split(' ') : [])];
let sptr = STACK_TOP - 32768; const put = (s) => { const b = Buffer.from(s + '\0'); M8.set(b, sptr); const a = sptr; sptr += b.length; return a; };
const argp = gargs.map(put), envp = env_.map(put); const rnd = sptr; M8.set(crypto.randomBytes(16), rnd); sptr += 16; const execfn = put(exeG);
const aux = [[3, EXE_BASE + ei.phoff], [4, 56], [5, ei.phnum], [6, PAGE], [7, ldBase], [8, 0], [9, EXE_BASE + ei.entry], [11, 0], [12, 0], [13, 0], [14, 0], [16, 0], [26, 0], [23, 0], [25, rnd], [31, execfn], [0, 0]];
const words = [gargs.length, ...argp, 0, ...envp, 0, ...aux.flat()]; sp &= ~15; words.forEach((v, i) => MV.setBigUint64(sp + 8 * i, BigInt(v), true));
r.sp.value = BigInt(sp);
let code = 0, err = null; const t0 = performance.now();
try { xcall(BigInt(entry)); err = new Error('returned from entry'); } catch (e) { if (e instanceof Exit) code = e.code; else err = e; }
const secs = (performance.now() - t0) / 1000;
stats.seconds = +secs.toFixed(3); stats.exit = code; stats.error = err ? String(err.stack || err).split('\n').slice(0, 6).join(' | ') : null;
stats.peakMmap = '0x' + peakMmap.toString(16); stats.brkUsed = brkCur - brkStart; stats.arenaMiB = ARENA; stats.opened = [...OPENED];
if (process.env.HOTOUT) for (const h of HOT) { const f = path.join(process.env.HOTOUT, h.rel.replace(/^\//, '').replace(/\//g, '_') + '.json'); let set = new Set(); try { set = new Set(JSON.parse(fs.readFileSync(f))); } catch {} for (let i = 0; i < h.n; i++) if (M8[h.at + i]) set.add((i << 2).toString(16)); fs.writeFileSync(f, JSON.stringify([...set])); stats['hot_' + path.basename(h.rel)] = set.size; }
stats.rssMB = +(process.memoryUsage().rss / 2 ** 20).toFixed(1);
try { const v8 = await import('node:v8'); const h = v8.getHeapCodeStatistics(); stats.codeStats = h; } catch {}
if (XPROF) {
  const syms = new Map();
  const symOf = (p) => { const mp = findMap(p); if (!mp) return '?'; if (!syms.has(mp.rel)) { const b = fs.readFileSync(H(mp.rel)); const dv = new DataView(b.buffer, b.byteOffset); const shoff = Number(dv.getBigUint64(0x28, true)), shnum = dv.getUint16(0x3c, true); const m = new Map();
      for (let k = 0; k < shnum; k++) { const o = shoff + 64 * k; const ty = dv.getUint32(o + 4, true); if (ty !== 11 && ty !== 2) continue; const off = Number(dv.getBigUint64(o + 24, true)), sz = Number(dv.getBigUint64(o + 32, true)), link = dv.getUint32(o + 40, true); const so = Number(dv.getBigUint64(shoff + 64 * link + 24, true));
        for (let e = off; e < off + sz; e += 24) { const nm = dv.getUint32(e, true), v = Number(dv.getBigUint64(e + 8, true)); if (v && (b[e + 4] & 0xf) === 2) { let z = so + nm; while (b[z]) z++; m.set(v, b.subarray(so + nm, z).toString()); } } }
      syms.set(mp.rel, m); }
    return path.basename(mp.rel) + ':' + (syms.get(mp.rel).get(p - mp.base) || ('+0x' + (p - mp.base).toString(16))); };
  const top = [...XPROF].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => { const [p, c] = k.split('|'); return { n, target: symOf(+p), caller: path.basename(c) }; });
  stats.xprof = top; stats.xprofDistinct = XPROF.size;
}
if (process.env.STATS) fs.writeFileSync(process.env.STATS, JSON.stringify(stats, null, 1));
if (err) { console.error('[run3] ERROR', stats.error); process.exitCode = 99; } else process.exitCode = code;
