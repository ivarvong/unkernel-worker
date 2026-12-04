# aarch64 static ELF -> wasm (wat) AOT translator spike.  usage: aot.py ELF OUT.wat MODEL(A|B)
import sys, os, struct, collections, json
import capstone
import neon
from capstone import arm64 as A
ELF, OUT, MODEL = sys.argv[1], sys.argv[2], sys.argv[3]
d = open(ELF, 'rb').read()
shoff = struct.unpack_from('<Q', d, 0x28)[0]
shentsize, shnum, shstrndx = struct.unpack_from('<HHH', d, 0x3a)
secs = [struct.unpack_from('<IIQQQQIIQQ', d, shoff + i * shentsize) for i in range(shnum)]
def cstr(off): return d[off:d.index(b'\0', off)].decode()
sname = lambda s: cstr(secs[shstrndx][4] + s[0])
S = {sname(s): s for s in secs}
XS = sorted((x for x in secs if x[2] & 4 and x[1] == 1), key=lambda x: x[3]); TBASE, TOFF = XS[0][3], XS[0][4]; TSIZE = XS[-1][3] + XS[-1][5] - TBASE
assert all(x[3] - TBASE == x[4] - TOFF for x in XS)
symtab = S.get('.symtab') or S['.dynsym']; strt = secs[symtab[6]]
funcs = {}; SJ = set(); LJ = set()
if '.eh_frame_hdr' in S:  # function starts from unwind table (works on stripped .so)
    h = S['.eh_frame_hdr']; hb = h[4]; hva = h[3]
    ver, epe, fce, te = d[hb], d[hb + 1], d[hb + 2], d[hb + 3]
    assert (fce, te) == (0x03, 0x3b), (fce, te)
    off = 4 + (4 if epe in (0x1b, 0x03) else 8)
    cnt = struct.unpack_from('<I', d, hb + off)[0]; off += 4
    for k in range(cnt):
        il, fa = struct.unpack_from('<ii', d, hb + off + 8 * k)
        va = hva + il
        if TBASE <= va < TBASE + TSIZE: funcs.setdefault(va, ('eh_%x' % va, 0))
for k in range(symtab[5] // 24):
    st_name, st_info, st_other, st_shndx, st_value, st_size = struct.unpack_from('<IBBHQQ', d, symtab[4] + k * 24)
    if (st_info & 0xf) == 2 and TBASE <= st_value < TBASE + TSIZE:
        funcs[st_value] = (cstr(strt[4] + st_name), st_size if st_value not in funcs else 0)
        if cstr(strt[4] + st_name) in ('setjmp', '_setjmp', '__setjmp'): SJ.add(st_value)
        if cstr(strt[4] + st_name) in ('longjmp', '_longjmp'): LJ.add(st_value)
# also asm labels without type (e.g. _start): add any symbol in text not inside a function
md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_ARM); md.detail = True; md.skipdata = True
insns = {i.address: i for i in md.disasm(d[TOFF:TOFF + TSIZE], TBASE) if i.id != 0}  # skipdata words = data in text
entry = struct.unpack_from('<Q', d, 0x18)[0]
# PLT stubs bound to setjmp/longjmp in another module (musl): the call site in this module owns the wasm-EH frame
if '.rela.plt' in S and '.plt' in S and '.dynsym' in S:
    _ds = S['.dynsym']; _dstr = secs[_ds[6]]; _rp = S['.rela.plt']; _plt = S['.plt'][3]
    for _k in range(_rp[5] // 24):
        _off, _info, _add = struct.unpack_from('<QQq', d, _rp[4] + 24 * _k)
        if _info & 0xffffffff != 1026: continue
        _nm = cstr(_dstr[4] + struct.unpack_from('<I', d, _ds[4] + 24 * (_info >> 32))[0])
        _stub = _plt + 32 + 16 * _k
        if _nm in ('setjmp', '_setjmp', '__setjmp', 'sigsetjmp', '__sigsetjmp'): SJ.add(_stub)
        if _nm in ('longjmp', '_longjmp', 'siglongjmp'): LJ.add(_stub)
        funcs.setdefault(_stub, ('plt_' + _nm, 16))
if entry and entry not in funcs and TBASE <= entry < TBASE + TSIZE:
    funcs[entry] = ('_entry', 0)
src = collections.Counter({'symbols+eh': len(funcs)})
for a0, i0 in insns.items():
    if i0.mnemonic == 'bl' and i0.operands and TBASE <= i0.operands[0].imm < TBASE + TSIZE and i0.operands[0].imm not in funcs:
        funcs[i0.operands[0].imm] = ('bl_%x' % i0.operands[0].imm, 0); src['bl_targets'] += 1
DPTR = set()
for sec in secs:
    if sec[1] in (1, 14, 15) and (sec[2] & 2) and not (sec[2] & 4) and sec[5] >= 8:  # PROGBITS/INIT/FINI_ARRAY, ALLOC, !EXEC
        for o in range(0, sec[5] - 7, 8):
            v = struct.unpack_from('<Q', d, sec[4] + o)[0]
            if TBASE <= v < TBASE + TSIZE and v % 4 == 0: DPTR.add(v)
src['data_code_ptrs'] = len(DPTR)
# fill sizes for size-0 funcs up to next func
fs = sorted(funcs)
for j, a in enumerate(fs):
    n, sz = funcs[a]
    if sz == 0: funcs[a] = (n, (fs[j + 1] if j + 1 < len(fs) else TBASE + TSIZE) - a)
untrans = collections.Counter(); stats = collections.Counter()
# region split to a fixpoint: every branch target reached from outside its region, and every relocation code pointer into a
# function without an in-function `br`, becomes a function (region) start. Regions fall through into the next by a call.
import bisect
BRS = [(a, i.operands[-1].imm) for a, i in insns.items() if (i.mnemonic in ('b', 'cbz', 'cbnz', 'tbz', 'tbnz') or i.mnemonic.startswith('b.')) and i.operands and i.operands[-1].type == capstone.arm64.ARM64_OP_IMM]
BRREG = sorted(a for a, i in insns.items() if i.mnemonic == 'br')
# code addresses materialised in code (adr; adrp + add) are function-pointer candidates, like relocation code pointers
ADRT = set(); _ia = sorted(insns)
for _k, _a in enumerate(_ia):
    _i = insns[_a]
    # (adr is left out: GCC switch tables use adr for the in-function base that `br` jumps relative to)
    if _i.mnemonic == 'adrp' and TBASE <= _i.operands[1].imm < TBASE + TSIZE + 4096:
        _r = _i.operands[0].reg
        for _j in _ia[_k + 1:_k + 9]:
            _n = insns[_j]
            if _n.mnemonic == 'add' and len(_n.operands) == 3 and _n.operands[1].type == capstone.arm64.ARM64_OP_REG and _n.operands[1].reg == _r and _n.operands[2].type == capstone.arm64.ARM64_OP_IMM:
                _t = _i.operands[1].imm + _n.operands[2].imm
                if TBASE <= _t < TBASE + TSIZE and _t % 4 == 0: ADRT.add(_t)
                break
src['adr_code_ptrs'] = len(ADRT)
# GCC switch tables: adrp+add TAB ; ldr{b,h} wI, [TAB, wK, uxtw #s] ; adr xB, L ; add xT, xB, wI, sxt{b,h} #2 ; br xT
# entries are read while the target stays inside the containing region; they become in-function `br` leaders
LOADS = [(p[3], p[2], p[5]) for p in [struct.unpack_from('<IIQQQQQQ', d, struct.unpack_from('<Q', d, 0x20)[0] + 56 * k) for k in range(struct.unpack_from('<H', d, 0x38)[0])] if p[0] == 1]
def rd_va(va, n):
    for pva, poff, pfsz in LOADS:
        if pva <= va and va + n <= pva + pfsz: return d[poff + va - pva: poff + va - pva + n]
    return None
SWT = {}; _A64 = capstone.arm64
for _k, _a in enumerate(_ia):
    _i = insns[_a]
    if _i.mnemonic != 'br': continue
    _win = [insns[x] for x in _ia[max(0, _k - 12):_k]]
    _adr = [w for w in _win if w.mnemonic == 'adr']; _ld = [w for w in _win if w.mnemonic in ('ldrb', 'ldrh', 'ldrsb', 'ldrsh', 'ldrsw', 'ldr') and len(w.operands) == 2 and w.operands[1].type == _A64.ARM64_OP_MEM and w.operands[1].mem.index]
    _ad = [w for w in _win if w.mnemonic == 'add' and len(w.operands) == 3 and w.operands[2].type == _A64.ARM64_OP_REG]
    if not (_adr and _ld and _ad): continue
    L_ = _adr[-1].operands[1].imm; ld = _ld[-1]; tabreg = ld.operands[1].mem.base
    sz = {'ldrb': 1, 'ldrh': 2, 'ldrsb': 1, 'ldrsh': 2, 'ldrsw': 4, 'ldr': 4}[ld.mnemonic]
    tab = None; pg = None
    for x in _ia[max(0, _k - 24):_k]:
        w = insns[x]
        if w.mnemonic == 'adrp' and w.operands[0].reg == tabreg: pg = w.operands[1].imm
        if w.mnemonic == 'add' and len(w.operands) == 3 and w.operands[0].reg == tabreg and w.operands[2].type == _A64.ARM64_OP_IMM and pg is not None: tab = pg + w.operands[2].imm
    if tab is None: continue
    sh = _ad[-1].operands[2].shift.value or 0; signed = _ad[-1].operands[2].ext in (_A64.ARM64_EXT_SXTB, _A64.ARM64_EXT_SXTH, _A64.ARM64_EXT_SXTW)
    fs_ = sorted(funcs); _f = fs_[bisect.bisect_right(fs_, _a) - 1] if bisect.bisect_right(fs_, _a) else TBASE
    _e = fs_[bisect.bisect_right(fs_, _a)] if bisect.bisect_right(fs_, _a) < len(fs_) else TBASE + TSIZE
    for j in range(4096):
        b_ = rd_va(tab + j * sz, sz)
        if b_ is None: break
        v = int.from_bytes(b_, 'little', signed=signed)
        t = L_ + (v << sh)
        if not (_f <= t < _e) or t not in insns: break
        SWT.setdefault(_a, set()).add(t)
src['switch_tables'] = len(SWT); src['switch_targets'] = sum(len(v) for v in SWT.values())
SWTALL = set().union(*SWT.values()) if SWT else set()
for it_ in range(50):
    fs = sorted(funcs); add = set()
    def reg_of(x): k = bisect.bisect_right(fs, x) - 1; return fs[k] if k >= 0 else None
    for a, t in BRS:
        if not (TBASE <= t < TBASE + TSIZE) or t in funcs or t not in insns: continue
        if reg_of(a) != reg_of(t): add.add(t)
    for x in DPTR | ADRT:
        if x in funcs or x not in insns: continue
        f = reg_of(x)
        if f is None or x in ADRT: add.add(x); continue
        nxt = fs[bisect.bisect_right(fs, x)] if bisect.bisect_right(fs, x) < len(fs) else TBASE + TSIZE
        k = bisect.bisect_left(BRREG, f)
        if not (k < len(BRREG) and BRREG[k] < nxt): add.add(x)
    if not add: break
    for t in add: funcs[t] = ('r_%x' % t, 0)
    src['split_%d' % it_] = len(add)
fs = sorted(funcs)
for j, a in enumerate(fs): funcs[a] = (funcs[a][0], (fs[j + 1] if j + 1 < len(fs) else TBASE + TSIZE) - a)

GPR = ['x%d' % i for i in range(31)] + ['sp']
COUNT = os.environ.get('COUNT')
SJSAVE = ['x%d' % k for k in range(19, 30)] + ['sp']
SPLOAD = '(if (i32.eq (global.get $spep) (global.get $epoch)) (then (local.set $cb_sp (global.get $spcb)) (local.set $cw_sp (global.get $spcw)) (local.set $d_sp (global.get $spd))))'
SPSAVE2 = '(global.set $spep (local.get $ep)) (global.set $spcb (local.get $cb_%s)) (global.set $spcw (local.get $cw_%s)) (global.set $spd (local.get $d_%s)) '
SPSAVE = '(global.set $spep (global.get $epoch)) (global.set $spcb (global.get $xcb)) (global.set $spcw (global.get $xcbw)) (global.set $spd (global.get $xd)) '
def canon(r):
    r = {'fp': 'x29', 'lr': 'x30', 'wsp': 'wsp'}.get(r, r)
    return r
def isW(r): return r[0] == 'w'
def gname(r):  # local name for gpr
    r = canon(r)
    if r in ('sp', 'wsp'): return 'sp'
    return 'x' + r[1:]
def vnum(r): return int(r[1:])
def isg(r): return bool(r) and (r[0] in 'xw' or r in ('sp', 'wsp'))

class Fn:
    def __init__(s): s.used = set(); s.vused = set()

import hashlib as _hl
MUSL_SHA = 'a965363d0cb99ab9b28f4c51ee6bb64162b4e204f0d20efda72541a2e4147a5e'  # Alpine musl ld-musl-aarch64.so.1 (build-id daf10b62...)
SEMOK = bool(os.environ.get('SEM')) and _hl.sha256(d).hexdigest() == MUSL_SHA
X0, X1, X2 = '(i32.wrap_i64 (global.get $gx0))', '(i32.wrap_i64 (global.get $gx1))', '(i32.wrap_i64 (global.get $gx2))'
SEMF = {  # semantic replacements: effect on memory + x0 per AAPCS64; caller-saved regs are left untouched (allowed by the ABI)
 'memcpy': '(memory.copy %s %s %s)' % (X0, X1, X2),
 'memmove': '(memory.copy %s %s %s)' % (X0, X1, X2),
 'memset': '(memory.fill %s %s %s)' % (X0, X1, X2),
 # memcmp: 8-byte stride while equal, then bytes; result = (int)(l[i] - r[i]) like musl's C memcmp
 'memcmp': """(local $a i32)(local $b i32)(local $n i32)(local.set $a %s)(local.set $b %s)(local.set $n %s)
  (block $D (loop $W (br_if $D (i32.lt_u (local.get $n) (i32.const 8))) (br_if $D (i64.ne (i64.load (local.get $a)) (i64.load (local.get $b))))
    (local.set $a (i32.add (local.get $a) (i32.const 8))) (local.set $b (i32.add (local.get $b) (i32.const 8))) (local.set $n (i32.sub (local.get $n) (i32.const 8))) (br $W)))
  (block $Z (loop $B (br_if $Z (i32.eqz (local.get $n)))
    (if (i32.ne (i32.load8_u (local.get $a)) (i32.load8_u (local.get $b))) (then (global.set $gx0 (i64.extend_i32_s (i32.sub (i32.load8_u (local.get $a)) (i32.load8_u (local.get $b))))) (return)))
    (local.set $a (i32.add (local.get $a) (i32.const 1))) (local.set $b (i32.add (local.get $b) (i32.const 1))) (local.set $n (i32.sub (local.get $n) (i32.const 1))) (br $B)))
  (global.set $gx0 (i64.const 0))""" % (X0, X1, X2),
 # strlen: bytes to 8-byte alignment, then aligned words with the has-zero-byte test (never crosses a page), then bytes
 'strlen': """(local $s i32)(local $p i32)(local $w i64)(local.set $s %s)(local.set $p (local.get $s))
  (block $A (loop $U (br_if $A (i32.eqz (i32.and (local.get $p) (i32.const 7)))) (if (i32.eqz (i32.load8_u (local.get $p))) (then (global.set $gx0 (i64.extend_i32_u (i32.sub (local.get $p) (local.get $s)))) (return))) (local.set $p (i32.add (local.get $p) (i32.const 1))) (br $U)))
  (block $F (loop $V (local.set $w (i64.load (local.get $p))) (br_if $F (i64.ne (i64.and (i64.sub (local.get $w) (i64.const 0x0101010101010101)) (i64.and (i64.xor (local.get $w) (i64.const -1)) (i64.const 0x8080808080808080))) (i64.const 0))) (local.set $p (i32.add (local.get $p) (i32.const 8))) (br $V)))
  (block $G (loop $Y (br_if $G (i32.eqz (i32.load8_u (local.get $p)))) (local.set $p (i32.add (local.get $p) (i32.const 1))) (br $Y)))
  (global.set $gx0 (i64.extend_i32_u (i32.sub (local.get $p) (local.get $s))))""" % X0,
}
def tr_func(addr, name, size):
    if SEMOK and name in SEMF:
        stats['sem_' + name] += 1
        return '(func $f%x ;; SEMANTIC %s (build-id pinned musl)\n %s)\n' % (addr, name, SEMF[name])
    if addr in SJ and not os.environ.get('NOEH'):
        return '(func $f%x ;; setjmp: state lives in the frame (wasm EH)\n (global.set $gx0 (i64.const 0)))\n' % addr
    if addr in LJ and not os.environ.get('NOEH'):
        return '(func $f%x ;; longjmp -> throw to the frame that called setjmp on this jmp_buf\n (global.set $ljval (global.get $gx1)) (throw $lj (global.get $gx0)))\n' % addr
    F = Fn(); end = addr + size; F.sjsites = []
    body_insns = [insns[a] for a in range(addr, end, 4) if a in insns]
    # leaders
    lead = {addr}
    for i in body_insns:
        m = i.mnemonic
        if m in ('b', 'cbz', 'cbnz', 'tbz', 'tbnz') or m.startswith('b.'):
            t = i.operands[-1].imm
            if addr <= t < end: lead.add(t)
            lead.add(i.address + 4)
        if m in ('ret', 'br', 'svc'): lead.add(i.address + 4)
        if m == 'bl' and i.operands[0].imm in SJ and not os.environ.get('NOEH'): lead.add(i.address + 4)
    has_br = any(i.mnemonic == 'br' for i in body_insns)
    ind = sorted(x for x in (DPTR | SWTALL) if addr < x < end and x in insns)
    F.ind = ind
    if has_br and ind and not os.environ.get('NOIND'):
        lead |= set(ind); stats['br_funcs_data_leaders'] += 1
    elif has_br and all(a in insns for a in range(addr, end, 4)):
        lead = set(range(addr, end, 4)); stats['br_funcs_all_leaders'] += 1
    lead = sorted(x for x in lead if addr <= x < end and x in insns)
    F.dense = has_br and len(lead) == size // 4; F.addr = addr; F.end = end
    F.bidx = {a: k for k, a in enumerate(lead)}
    if has_br and ind and not F.dense:
        for x in ind: INDMAP.append((x, F.bidx[x]))
    bidx = {a: k for k, a in enumerate(lead)}
    out = []
    def R(r, want64=None):  # read gpr expr; type by reg width
        r = canon(r)
        if r in ('xzr',): return '(i64.const 0)'
        if r in ('wzr',): return '(i32.const 0)'
        g = gname(r); F.used.add(g)
        if isW(r) or r == 'wsp': return '(i32.wrap_i64 (local.get $%s))' % g
        return '(local.get $%s)' % g
    def W(r, e):
        r = canon(r)
        if r in ('xzr', 'wzr'): return '(drop %s)' % e
        g = gname(r); F.used.add(g)
        if isW(r) or r == 'wsp': return '(local.set $%s (i64.extend_i32_u %s))' % (g, e)
        return '(local.set $%s %s)' % (g, e)
    def T(r): return 'i32' if isW(canon(r)) or canon(r) in ('wzr', 'wsp') else 'i64'
    def VR(r, kind):  # fp scalar read: d/s/q/b/h
        n = vnum(r); F.vused.add(n)
        if r[0] == 'd': return '(f64.reinterpret_i64 (local.get $vl%d))' % n
        if r[0] == 's': return '(f32.reinterpret_i32 (i32.wrap_i64 (local.get $vl%d)))' % n
        raise KeyError(r)
    def VW(r, e):
        n = vnum(r); F.vused.add(n)
        if r[0] == 'd': return '(local.set $vl%d (i64.reinterpret_f64 %s)) (local.set $vh%d (i64.const 0))' % (n, e, n)
        if r[0] == 's': return '(local.set $vl%d (i64.extend_i32_u (i32.reinterpret_f32 %s))) (local.set $vh%d (i64.const 0))' % (n, e, n)
        raise KeyError(r)
    def shifted(o, t):  # operand with shift/extend, result type t
        if o.type == A.ARM64_OP_IMM:
            v = o.imm
            if o.shift.type == A.ARM64_SFT_LSL: v <<= o.shift.value
            v &= (1 << (64 if t == 'i64' else 32)) - 1
            bits = 64 if t == 'i64' else 32
            return '(%s.const %d)' % (t, v - (1 << bits) if v >> (bits - 1) else v)
        r = canon(o.reg and md.reg_name(o.reg))
        e = R(r); rt = T(r)
        if o.ext:
            ex = o.ext
            src32 = e if rt == 'i32' else '(i32.wrap_i64 %s)' % e
            if ex in (A.ARM64_EXT_UXTW,): e64 = '(i64.extend_i32_u %s)' % src32
            elif ex == A.ARM64_EXT_SXTW: e64 = '(i64.extend_i32_s %s)' % src32
            elif ex == A.ARM64_EXT_UXTB: e64 = '(i64.and (i64.extend_i32_u %s) (i64.const 255))' % src32
            elif ex == A.ARM64_EXT_UXTH: e64 = '(i64.and (i64.extend_i32_u %s) (i64.const 65535))' % src32
            elif ex == A.ARM64_EXT_SXTB: e64 = '(i64.extend8_s (i64.extend_i32_u %s))' % src32
            elif ex == A.ARM64_EXT_SXTH: e64 = '(i64.extend16_s (i64.extend_i32_u %s))' % src32
            else: e64 = e if rt == 'i64' else '(i64.extend_i32_u %s)' % e
            if o.shift.value: e64 = '(i64.shl %s (i64.const %d))' % (e64, o.shift.value)
            return e64 if t == 'i64' else '(i32.wrap_i64 %s)' % e64
        if rt != t: e = '(i64.extend_i32_u %s)' % e if t == 'i64' else '(i32.wrap_i64 %s)' % e
        st = o.shift.type
        if st and o.shift.value:
            op = {A.ARM64_SFT_LSL: 'shl', A.ARM64_SFT_LSR: 'shr_u', A.ARM64_SFT_ASR: 'shr_s', A.ARM64_SFT_ROR: 'rotr'}[st]
            e = '(%s.%s %s (%s.const %d))' % (t, op, e, t, o.shift.value)
        return e
    def ea(i, mo):  # effective address i64 and writeback stmts
        m = mo.mem; base = canon(md.reg_name(m.base)); b = R(base); cache[0] = 's' if base == 'sp' else 'g'; slot[0] = gname(base)
        if m.index:
            ir = canon(md.reg_name(m.index)); ie = R(ir)
            ex = mo.ext
            if T(ir) == 'i32': ie = '(i64.extend_i32_s %s)' % ie if ex == A.ARM64_EXT_SXTW else '(i64.extend_i32_u %s)' % ie
            elif ex == A.ARM64_EXT_SXTW: ie = '(i64.extend_i32_s (i32.wrap_i64 %s))' % ie
            elif ex == A.ARM64_EXT_UXTW: ie = '(i64.extend_i32_u (i32.wrap_i64 %s))' % ie
            if mo.shift.value: ie = '(i64.shl %s (i64.const %d))' % (ie, mo.shift.value)
            return '(i64.add %s %s)' % (b, ie), None, None
        post = len(i.operands) >= 2 and i.operands[-1].type == A.ARM64_OP_IMM and i.writeback
        if post:
            return b, base, '(i64.add %s (i64.const %d))' % (b, i.operands[-1].imm)
        a = '(i64.add %s (i64.const %d))' % (b, m.disp) if m.disp else b
        if i.writeback: return a, base, a
        return a, None, None
    cache = ['g']; slot = ['sp']; F.slots = set(); F.bslots = set()
    def H(a, n=8, w=0):  # -> i32 host addr
        if MODEL in ('P0', 'P1', 'P2', 'P3'): return HP(a, n, w)
        if MODEL == 'A' and os.environ.get('INLEA'): return ('(i32.and (i32.wrap_i64 %s) (i32.const ' + os.environ['MASK'] + '))') % a if os.environ.get('MASK') else '(i32.wrap_i64 %s)' % a  # flat model: inline (V8 did not inline $ea into the 50%-of-time eval loop)
        if MODEL != 'C': return '(call $ea %s)' % a
        c = cache[0]; stats['ea_' + c] += 1
        return '(block (result i32) (local.set $ta %s) (if (i64.ne (i64.shr_u (local.get $ta) (i64.const 12)) (local.get $lp%s)) (then (local.set $ld%s (call $eadelta (local.get $ta))) (local.set $lp%s (i64.shr_u (local.get $ta) (i64.const 12))))) (i32.wrap_i64 (i64.add (local.get $ta) (local.get $ld%s))))' % (a, c, c, c, c)
    def HP(a, n, w):
        cnt = '(global.set $nacc (i64.add (global.get $nacc) (i64.const 1)))' if COUNT else ''
        if MODEL == 'P0':
            need = 3 if w else 1
            return '(block (result i32) %s(local.set $ta %s) (local.set $te (i32.load offset=4194304 (i32.shl (i32.wrap_i64 (i64.shr_u (local.get $ta) (i64.const 12))) (i32.const 2)))) (if (result i32) (i32.and (i32.eq (i32.and (local.get $te) (i32.const %d)) (i32.const %d)) (i32.le_u (i32.and (i32.wrap_i64 (local.get $ta)) (i32.const 4095)) (i32.const %d))) (then (i32.add (i32.and (local.get $te) (i32.const -4096)) (i32.and (i32.wrap_i64 (local.get $ta)) (i32.const 4095)))) (else (call $xl (local.get $ta) (i32.const %d) (i32.const %d)))))' % (cnt, a, need, need, 4096 - n, n, w)
        k = slot[0]; F.slots.add(k); F.bslots.add(k)
        cb = '$cw_%s' % k if w else '$cb_%s' % k
        need = 3 if w else 1
        walk = '(local.set $te (i32.load offset=4194304 (i32.shl (i32.wrap_i64 (i64.shr_u (local.get $ta) (i64.const 12))) (i32.const 2)))) (if (result i32) (i32.and (i32.and (i32.eq (i32.and (local.get $te) (i32.const %d)) (i32.const %d)) (i32.le_u (i32.and (i32.wrap_i64 (local.get $ta)) (i32.const 4095)) (i32.const %d))) (i64.lt_u (local.get $ta) (i64.const 0x40000000))) (then %s(local.set $cb_%s (i64.and (local.get $ta) (i64.const -4096))) (local.set $d_%s (i64.sub (i64.extend_i32_u (i32.and (local.get $te) (i32.const -4096))) (local.get $cb_%s))) (local.set $cw_%s (select (local.get $cb_%s) (i64.const 0x4000000000000000) (i32.and (local.get $te) (i32.const 2)))) %s(i32.wrap_i64 (i64.add (local.get $ta) (local.get $d_%s)))) (else @SLOW@))' % (need, need, 4096 - n, '(global.set $nxl (i64.add (global.get $nxl) (i64.const 1)))' if COUNT else '', k, k, k, k, k, SPSAVE2 % (k, k, k) if (k == 'sp' and MODEL == 'P3') else '', k)
        slow = '(local.set $ti2 (call $xl (local.get $ta) (i32.const %d) (i32.const %d))) (if (i32.ne (global.get $epoch) (local.get $ep)) (then (local.set $ep (global.get $epoch)) @RSTALL@)) (local.set $cb_%s (global.get $xcb)) (local.set $cw_%s (global.get $xcbw)) (local.set $d_%s (global.get $xd)) %s(local.get $ti2)' % (n, w, k, k, k, SPSAVE if (k == 'sp' and MODEL == 'P3') else '')
        if not os.environ.get('XLCALL'): slow = walk.replace('@SLOW@', slow)
        return '(block (result i32) %s(local.set $ta %s) (if (result i32) (i64.le_u (i64.sub (local.get $ta) (local.get %s)) (i64.const %d)) (then (i32.wrap_i64 (i64.add (local.get $ta) (local.get $d_%s)))) (else %s)))' % (cnt, a, cb, 4096 - n, k, slow)
    flag = [None]  # statically known flag setter in this block: ('sub'|'add'|'log', type)
    def setflags(kind, t, a, b, r):
        flag[0] = (kind, t)
        ext = (lambda e: e) if t == 'i64' else (lambda e: '(i64.extend_i32_u %s)' % e)
        k = {'sub': 0, 'add': 1, 'log': 2}[kind] + (0 if t == 'i64' else 3)
        return '(local.set $fa %s) (local.set $fb %s) (local.set $fr %s) (local.set $fk (i32.const %d))' % (ext(a), ext(b), ext(r), k)
    def cond(cc):
        if cc == A.ARM64_CC_AL: return '(i32.const 1)'
        f = flag[0]
        if f and f[0] in ('sub', 'log', 'add'):
            kind, t = f
            fa, fb, fr = '(local.get $fa)', '(local.get $fb)', '(local.get $fr)'
            if t == 'i32': fa, fb, fr = ['(i32.wrap_i64 %s)' % x for x in (fa, fb, fr)]
            z = '(%s.const 0)' % t
            if kind == 'sub':
                m = {1: 'eq', 2: 'ne', 3: 'ge_u', 4: 'lt_u', 9: 'gt_u', 10: 'le_u', 11: 'ge_s', 12: 'lt_s', 13: 'gt_s', 14: 'le_s'}.get(cc)
                if m: stats['cc_fast'] += 1; return '(%s.%s %s %s)' % (t, m, fa, fb)
            m = {1: 'eq', 2: 'ne', 5: 'lt_s', 6: 'ge_s'}.get(cc)
            if kind == 'log': m = {1: 'eq', 2: 'ne', 5: 'lt_s', 6: 'ge_s', 11: 'ge_s', 12: 'lt_s', 13: 'gt_s', 14: 'le_s'}.get(cc)
            if m: stats['cc_fast'] += 1; return '(%s.%s %s %s)' % (t, m, fr, z)
        stats['cc_slow'] += 1
        return '(call $cond (i32.const %d) (call $nzcv (local.get $fk) (local.get $fa) (local.get $fb) (local.get $fr)))' % cc
    def goto(t, here_k):
        if t in bidx:
            k = bidx[t]
            if k > here_k: return '(br $E%d)' % k
            stats['backedge'] += 1
            pass
            fuel = '(local.set $fu (i32.sub (local.get $fu) (i32.const 1))) (if (i32.lt_s (local.get $fu) (i32.const 0)) (then @SYNCOUT@ (call $preempt) (local.set $fu (global.get $fuel)))) ' if os.environ.get('FUEL') else ''
            return fuel + '(local.set $lbl (i32.const %d)) (br $L)' % k
        # tail jump outside function
        if t in funcs: return '@SYNCOUT@ (return_call $f%x)' % t
        return '(call $untr (i64.const %d)) (unreachable)' % t
    def callto(t):
        if t in funcs: return '(call $f%x)' % t
        return '(call $dispatch (i64.add (global.get $base) (i64.const %d)))' % t
    cur_k = 0; BS = []
    for i in body_insns:
        a = i.address
        if a in bidx:
            k = bidx[a]
            if k > 0: out.append(') ;; E%d\n' % k)
            if MODEL == 'P1': out.append('@RSTB%d@' % k); BS.append(F.bslots); F.bslots = set()
            cur_k = k; flag[0] = None
        m = i.mnemonic; ops = i.operands
        rn = [canon(md.reg_name(o.reg)) if o.type == A.ARM64_OP_REG else None for o in ops]
        stats['insn'] += 1
        try:
            s = emit(i, m, ops, rn, R, W, T, VR, VW, shifted, ea, H, setflags, cond, goto, callto, cur_k, flag, F)
        except (KeyError, NotImplementedError, IndexError, TypeError, AttributeError) as ex:
            s = None
        if s is None:
            untrans[m] += 1
            s = '@SYNCOUT@ (call $untr (i64.add (global.get $base) (i64.const %d))) (unreachable)' % a
        out.append('    ;; %x %s %s\n    %s\n' % (a, m, i.op_str, s))
        nxt = a + 4
        if nxt in bidx and not (m in ('b', 'ret', 'br') or s.endswith('(unreachable)')):
            pass  # fallthrough into next block: natural
    FALL = (' (return_call $f%x)' % end) if end in funcs else ''
    n = len(lead)
    regs = sorted(F.used); vregs = sorted(F.vused)
    inval = ('(local.set $lps (i64.const -1))(local.set $lpg (i64.const -1))' if MODEL == 'C' else '') + ('(local.set $fu (global.get $fuel))' if os.environ.get('FUEL') else '')
    sync_in = inval + ''.join('(local.set $%s (global.get $g%s))' % (r, r) for r in regs) + ''.join('(local.set $vl%d (global.get $gvl%d))(local.set $vh%d (global.get $gvh%d))' % (v, v, v, v) for v in vregs)
    sync_out = ('(global.set $fuel (local.get $fu))' if os.environ.get('FUEL') else '') + ''.join('(global.set $g%s (local.get $%s))' % (r, r) for r in regs) + ''.join('(global.set $gvl%d (local.get $vl%d))(global.set $gvh%d (local.get $vh%d))' % (v, v, v, v) for v in vregs)
    sl = sorted(F.slots)
    SENT = '(i64.const 0x4000000000000000)'
    rst = lambda ks: ''.join('(local.set $cb_%s %s)(local.set $cw_%s %s)' % (k, SENT, k, SENT) for k in sorted(ks))
    if MODEL == 'P1':
        BS.append(F.bslots)
    if MODEL in ('P1', 'P2', 'P3'):
        ent = '(local.set $ep (global.get $epoch))' + rst(F.slots)
        if MODEL == 'P3' and 'sp' in F.slots: ent += SPLOAD
        sync_in = ent + sync_in
    ARGS = {'x%d' % k for k in range(9)} | {'sp', 'x30'}; CLOB = {'x%d' % k for k in range(19)}
    sync_out_a = ''.join('(global.set $g%s (local.get $%s))' % (r, r) for r in regs if r in ARGS) + ''.join('(global.set $gvl%d (local.get $vl%d))(global.set $gvh%d (local.get $vh%d))' % (v, v, v, v) for v in vregs if v < 8)
    sync_in_a = ''.join('(local.set $%s (global.get $g%s))' % (r, r) for r in regs if r in CLOB) + ''.join('(local.set $vl%d (global.get $gvl%d))(local.set $vh%d (global.get $gvh%d))' % (v, v, v, v) for v in vregs if not 8 <= v < 16)
    RES = {'x%d' % k for k in range(8)}
    sync_ret = ''.join('(global.set $g%s (local.get $%s))' % (r, r) for r in regs if r in RES) + ''.join('(global.set $gvl%d (local.get $vl%d))(global.set $gvh%d (local.get $vh%d))' % (v, v, v, v) for v in vregs if v < 8)
    entry_in = ''.join('(local.set $%s (global.get $g%s))' % (r, r) for r in regs if r in ARGS) + ''.join('(local.set $vl%d (global.get $gvl%d))(local.set $vh%d (global.get $gvh%d))' % (v, v, v, v) for v in vregs if v < 8)
    bodytxt = ''.join(out).replace('@SYNCRET@', sync_ret).replace('@SYNCOUTA@', sync_out_a).replace('@SYNCINA@', sync_in_a).replace('@SYNCOUT@', sync_out).replace('@SYNCIN@', sync_in.replace(ent, '') if MODEL in ('P1', 'P2', 'P3') else sync_in)
    if MODEL == 'P1':
        for k in range(len(BS) - 1): bodytxt = bodytxt.replace('@RSTB%d@' % k, rst(BS[k + 1]))
        bodytxt = bodytxt.replace('@EPCHK@', rst(F.slots))
    elif MODEL in ('P2', 'P3'):
        bodytxt = bodytxt.replace('@EPCHK@', '(if (i32.ne (global.get $epoch) (local.get $ep)) (then (local.set $ep (global.get $epoch)) %s))' % rst(F.slots))
    bodytxt = bodytxt.replace('@EPCHK@', '').replace('@RSTALL@', rst(F.slots))
    locs = ''.join('(local $cb_%s i64)(local $cw_%s i64)(local $d_%s i64)' % (k, k, k) for k in sl) + '(local $ep i32)(local $te i32)(local $ti2 i32)' + ''.join('(local $%s i64)' % r for r in regs) + ''.join('(local $vl%d i64)(local $vh%d i64)' % (v, v) for v in vregs)
    if os.environ.get('ABI') == '2': sync_in = (ent if MODEL in ('P1', 'P2', 'P3') else '') + inval + entry_in
    head = '(func $f%x ;; %s\n  %s (local $vt v128)(local $lbl i32)(local $fa i64)(local $fb i64)(local $fr i64)(local $fk i32)(local $t i64)(local $t2 i64)(local $ti i32)(local $ta i64)(local $lps i64)(local $lpg i64)(local $lds i64)(local $ldg i64)(local $fu i32)\n  %s\n' % (addr, name, locs, sync_in)
    disp = '(br_table %s (local.get $lbl))' % ' '.join('$E%d' % k for k in range(n))
    opens = ''.join('(block $E%d ' % k for k in range(n - 1, -1, -1))
    if F.sjsites:
        rest = ''.join('(local.set $%s (local.get $sj_%s))' % (r, r) for r in SJSAVE)
        catch = '(catch $lj (local.set $t2 (pop i64)) (if (i64.ne (local.get $t2) (local.get $sjb)) (then (throw $lj (local.get $t2)))) %s (local.set $x0 (select (global.get $ljval) (i64.const 1) (i64.ne (global.get $ljval) (i64.const 0)))) (local.set $lbl (local.get $sjsite)) (br $RJ))' % rest
        txt = head + '(loop $RJ (try (do (loop $L ' + opens + disp + ') ;; E0\n' + bodytxt + '\n  ' + sync_out + FALL + ' (return))) ' + catch + ')) (unreachable))\n'
        locs_sj = '(local $sjb i64)(local $sjsite i32)' + ''.join('(local $sj_%s i64)' % r for r in SJSAVE)
        txt = txt.replace('(local $lbl i32)', locs_sj + '(local $lbl i32)', 1)
        stats['setjmp_frames'] += 1
    else:
        txt = head + '  (loop $L ' + opens + disp + ') ;; E0\n' + bodytxt + '\n  ' + sync_out + FALL + ' (return)))\n'
    # note: the final ')' after body closes E(n-1)... structure: opens n blocks; E0 closed after disp; each subsequent leader closes one.
    return txt

def cmpfl(i, m, ops, rn, R, T, shifted, setflags, sub):
    t = T(rn[0]); a = R(rn[0]); b = shifted(ops[1], t)
    return '(local.set $t (%s)) ' % 'i64.const 0' + setflags('sub' if sub else 'add', t, a, b, '(%s.%s %s %s)' % (t, 'sub' if sub else 'add', a, b))

def emit(i, m, ops, rn, R, W, T, VR, VW, shifted, ea, H, setflags, cond, goto, callto, cur_k, flag, F):
    L = '@SYNCOUT@'; RL = '@SYNCIN@'
    def t0(): return T(rn[0])
    if m in ('ldnp', 'stnp'): m = m[:2] + 'p'
    x_ = neon.emit_ldst(i, m, ops, rn, R, W, T, F, ea, H) or neon.emit_ext(i, m, ops, rn, R, W, T, F, ea, H, md)
    if x_: stats['ext_' + m] += 1; return x_
    VEC8 = (A.ARM64_VAS_8B, A.ARM64_VAS_16B)
    if m in ('dup', 'cmeq', 'umaxv', 'uminv') and rn[0]:
        q = any(o.type == A.ARM64_OP_REG and o.vas == A.ARM64_VAS_16B for o in ops)
        if m == 'dup' and ops[0].vas in VEC8 and isg(rn[1]) and not ops[1].vector_index >= 0:
            n = vnum(rn[0]); F.vused.add(n); v = '(i64.mul (i64.and %s (i64.const 255)) (i64.const 0x0101010101010101))' % (R(rn[1]) if T(rn[1]) == 'i64' else '(i64.extend_i32_u %s)' % R(rn[1]))
            return '(local.set $vl%d %s) (local.set $vh%d %s)' % (n, v, n, '(local.get $vl%d)' % n if q else '(i64.const 0)')
        if m == 'cmeq' and ops[0].vas in VEC8 and ops[2].type == A.ARM64_OP_REG:
            a, b, c = vnum(rn[0]), vnum(rn[1]), vnum(rn[2]); F.vused |= {a, b, c}
            return '(local.set $t (call $cmeq8 (local.get $vl%d) (local.get $vl%d))) (local.set $vh%d %s) (local.set $vl%d (local.get $t))' % (b, c, a, '(call $cmeq8 (local.get $vh%d) (local.get $vh%d))' % (b, c) if q else '(i64.const 0)', a)
        if m in ('umaxv', 'uminv') and rn[0][0] == 'b' and ops[1].vas in VEC8:
            a, b = vnum(rn[0]), vnum(rn[1]); F.vused |= {a, b}; f = '$' + m + '8'
            v = '(call %s (local.get $vl%d))' % (f, b)
            if q: v = '(call %s (i64.or (i64.const %d) (i64.or (i64.shl %s (i64.const 8)) (call %s (local.get $vh%d)))))' % (f, -65536 if m == 'uminv' else 0, v, f, b)
            return '(local.set $vl%d %s) (local.set $vh%d (i64.const 0))' % (a, v, a)
    if m == 'movi' and ops[0].vas in VEC8 and ops[1].type == A.ARM64_OP_IMM and not ops[1].shift.value:
        n0 = vnum(rn[0]); F.vused.add(n0); q = ops[0].vas == A.ARM64_VAS_16B; v = (ops[1].imm & 255) * 0x0101010101010101
        v = v - (1 << 64) if v >> 63 else v
        return '(local.set $vl%d (i64.const %d)) (local.set $vh%d (i64.const %d))' % (n0, v, n0, v if q else 0)
    if m in ('bsl', 'bit', 'bif') and ops[0].vas in VEC8:
        a_, b_, c_ = vnum(rn[0]), vnum(rn[1]), vnum(rn[2]); F.vused |= {a_, b_, c_}; q = ops[0].vas == A.ARM64_VAS_16B
        def sel(h):  # d n m  -> bsl: (d&n)|(~d&m); bit: (n&m)|(d&~m); bif: (d&m)|(n&~m)
            d_, n_, m_ = '(local.get $v%s%d)' % (h, a_), '(local.get $v%s%d)' % (h, b_), '(local.get $v%s%d)' % (h, c_)
            nt = lambda x: '(i64.xor %s (i64.const -1))' % x
            if m == 'bsl': return '(i64.or (i64.and %s %s) (i64.and %s %s))' % (d_, n_, nt(d_), m_)
            if m == 'bit': return '(i64.or (i64.and %s %s) (i64.and %s %s))' % (n_, m_, d_, nt(m_))
            return '(i64.or (i64.and %s %s) (i64.and %s %s))' % (d_, m_, n_, nt(m_))
        return '(local.set $t %s) (local.set $vh%d %s) (local.set $vl%d (local.get $t))' % (sel('l'), a_, sel('h') if q else '(i64.const 0)', a_)
    if any(r and r[0] == 'v' for r in rn) and m not in ('mov', 'cnt', 'addv', 'movi'): return None
    if m == 'nop' or m in ('clrex', 'dmb', 'dsb', 'isb', 'prfm', 'hint', 'yield'): return '(nop)'
    if m in ('mov', 'mvn', 'neg', 'movz') and len(ops) == 2 and isg(rn[0]):
        t = t0()
        if ops[1].type == A.ARM64_OP_REG and not isg(rn[1]) and rn[1] not in ('xzr', 'wzr'):
            raise NotImplementedError
        v = shifted(ops[1], t)
        if m == 'mvn': v = '(%s.xor %s (%s.const -1))' % (t, v, t)
        if m == 'neg': v = '(%s.sub (%s.const 0) %s)' % (t, t, v)
        return W(rn[0], v)
    if m == 'mov' and rn[0] and rn[0][0] == 'v' and rn[1] and rn[1][0] == 'v':
        a, b = vnum(rn[0]), vnum(rn[1]); F.vused |= {a, b}
        return '(local.set $vl%d (local.get $vl%d)) (local.set $vh%d (local.get $vh%d))' % (a, b, a, b)
    if m == 'movk':
        t = t0(); sh = ops[1].shift.value; mask = ~(0xffff << sh) & ((1 << (64 if t == 'i64' else 32)) - 1)
        def c(v): return '(%s.const %d)' % (t, v - (1 << (64 if t == 'i64' else 32)) if v >= (1 << (63 if t == 'i64' else 31)) else v)
        return W(rn[0], '(%s.or (%s.and %s %s) %s)' % (t, t, R(rn[0]), c(mask), c(ops[1].imm << sh)))
    if m in ('adrp', 'adr'): return W(rn[0], '(i64.add (global.get $base) (i64.const %d))' % ops[1].imm)
    if m in ('add', 'sub', 'adds', 'subs', 'and', 'orr', 'eor', 'bic', 'orn', 'ands', 'eon', 'bics') and len(ops) == 3 and isg(rn[0]) and isg(rn[1]):
        t = t0(); a = R(rn[1]) if T(rn[1]) == t else '(i32.wrap_i64 %s)' % R(rn[1]); b = shifted(ops[2], t)
        base = m.rstrip('s') if m not in ('bics',) else 'bic'
        if m == 'ands': base = 'and'
        if m in ('bic', 'bics'): b = '(%s.xor %s (%s.const -1))' % (t, b, t); base = 'and'
        if m == 'orn': b = '(%s.xor %s (%s.const -1))' % (t, b, t); base = 'or'
        if m == 'eon': b = '(%s.xor %s (%s.const -1))' % (t, b, t); base = 'xor'
        op = {'add': 'add', 'sub': 'sub', 'and': 'and', 'orr': 'or', 'eor': 'xor', 'or': 'or', 'xor': 'xor'}[base]
        r = '(%s.%s %s %s)' % (t, op, a, b)
        if m in ('adds', 'subs', 'ands', 'bics'):
            tv = '$t' ; fl = setflags({'add': 'add', 'sub': 'sub'}.get(op, 'log'), t, a, b, r)
            return fl + ' ' + W(rn[0], '(%s (local.get $fr))' % ('i32.wrap_i64' if t == 'i32' else 'nop_i64'))
        return W(rn[0], r)
    if m in ('cmp', 'cmn', 'tst'):
        t = t0(); a = R(rn[0]); b = shifted(ops[1], t)
        op = {'cmp': 'sub', 'cmn': 'add', 'tst': 'and'}[m]
        return setflags({'and': 'log'}.get(op, op), t, a, b, '(%s.%s %s %s)' % (t, op, a, b))
    if m == 'negs':
        t = t0(); b = shifted(ops[1], t); z = '(%s.const 0)' % t
        return setflags('sub', t, z, b, '(%s.sub %s %s)' % (t, z, b)) + ' ' + W(rn[0], '(%s (local.get $fr))' % ('i32.wrap_i64' if t == 'i32' else 'nop_i64'))
    if m == 'ccmp' or m == 'ccmn':
        t = t0(); a = R(rn[0]); b = shifted(ops[1], t); nz = ops[2].imm
        c = cond(i.cc)
        op = 'sub' if m == 'ccmp' else 'add'
        fl = setflags(op, t, a, b, '(%s.%s %s %s)' % (t, op, a, b))
        flag[0] = None
        # else: explicit nzcv kind 6
        return '(if %s (then %s) (else (local.set $fk (i32.const 6)) (local.set $fr (i64.const %d))))' % (c, fl, nz)
    if m in ('adc', 'adcs', 'sbc', 'sbcs', 'ngc', 'ngcs') and t0() == 'i64':
        cin = '(i32.and (i32.shr_u (call $nzcv (local.get $fk) (local.get $fa) (local.get $fb) (local.get $fr)) (i32.const 1)) (i32.const 1))'
        if m.startswith('ngc'): a, b = '(i64.const 0)', R(rn[1])
        else: a, b = R(rn[1]), R(rn[2])
        f = '$adcf' if m.startswith('adc') else '$sbcf'
        s = W(rn[0], '(call %s %s %s %s)' % (f, a, b, cin))
        if m.endswith('s'):
            flag[0] = None; s += ' (local.set $fk (i32.const 6)) (local.set $fr (i64.extend_i32_u (global.get $cfl)))'
        return s
    if m == 'extr' and isg(rn[0]):
        t = t0(); bits = 64 if t == 'i64' else 32; lsb = ops[3].imm
        if lsb == 0: return W(rn[0], R(rn[2]))
        return W(rn[0], '(%s.or (%s.shr_u %s (%s.const %d)) (%s.shl %s (%s.const %d)))' % (t, t, R(rn[2]), t, lsb, t, R(rn[1]), t, bits - lsb))
    if m == 'fcsel' and rn[0][0] in 'ds':
        return VW(rn[0], '(select %s %s %s)' % (VR(rn[1], 0), VR(rn[2], 0), cond(i.cc)))
    if m in ('frintm', 'frintp', 'frintz', 'frintn') and rn[0][0] in 'ds':
        t = 'f64' if rn[0][0] == 'd' else 'f32'; op = {'frintm': 'floor', 'frintp': 'ceil', 'frintz': 'trunc', 'frintn': 'nearest'}[m]
        return VW(rn[0], '(%s.%s %s)' % (t, op, VR(rn[1], 0)))
    if m in ('fcvtms', 'fcvtps', 'fcvtmu', 'fcvtpu') and isg(rn[0]):
        t = t0(); ft = 'f64' if rn[1][0] == 'd' else 'f32'; op = 'floor' if m[4] == 'm' else 'ceil'
        return W(rn[0], '(%s.trunc_sat_%s_%s (%s.%s %s))' % (t, ft, 's' if m.endswith('s') else 'u', ft, op, VR(rn[1], 0)))
    if m in ('fccmp', 'fccmpe') and rn[0][0] in 'ds':
        t = 'f64' if rn[0][0] == 'd' else 'f32'; c = cond(i.cc); nz = ops[2].imm; flag[0] = None
        return '(if %s (then (local.set $fr (i64.extend_i32_u (call $fcmp_%s %s %s)))) (else (local.set $fr (i64.const %d)))) (local.set $fk (i32.const 6))' % (c, t, VR(rn[0], 0), VR(rn[1], 0), nz)
    if m in ('lsl', 'lsr', 'asr', 'ror'):
        t = t0(); op = {'lsl': 'shl', 'lsr': 'shr_u', 'asr': 'shr_s', 'ror': 'rotr'}[m]
        b = shifted(ops[2], t) if ops[2].type == A.ARM64_OP_IMM else R(rn[2])
        return W(rn[0], '(%s.%s %s %s)' % (t, op, R(rn[1]), b))
    if m in ('mul', 'madd', 'msub', 'mneg'):
        t = t0(); p = '(%s.mul %s %s)' % (t, R(rn[1]), R(rn[2]))
        if m == 'madd': p = '(%s.add %s %s)' % (t, R(rn[3]), p)
        if m == 'msub': p = '(%s.sub %s %s)' % (t, R(rn[3]), p)
        if m == 'mneg': p = '(%s.sub (%s.const 0) %s)' % (t, t, p)
        return W(rn[0], p)
    if m in ('udiv', 'sdiv'):
        t = t0(); a, b = R(rn[1]), R(rn[2])
        return '(local.set $t (i64.const 0)) ' + W(rn[0], '(call $%s_%s %s %s)' % (m, t, a, b))
    if m == 'umulh': return W(rn[0], '(call $umulh %s %s)' % (R(rn[1]), R(rn[2])))
    if m == 'smulh': return W(rn[0], '(call $smulh %s %s)' % (R(rn[1]), R(rn[2])))
    if m in ('umull', 'smull'):
        e = 'i64.extend_i32_u' if m == 'umull' else 'i64.extend_i32_s'
        return W(rn[0], '(i64.mul (%s %s) (%s %s))' % (e, R(rn[1]), e, R(rn[2])))
    if m in ('umaddl', 'smaddl'):
        e = 'i64.extend_i32_u' if m == 'umaddl' else 'i64.extend_i32_s'
        return W(rn[0], '(i64.add %s (i64.mul (%s %s) (%s %s)))' % (R(rn[3]), e, R(rn[1]), e, R(rn[2])))
    if m in ('sxtw', 'sxtb', 'sxth', 'uxtb', 'uxth'):
        src = R(rn[1]); s32 = src if T(rn[1]) == 'i32' else '(i32.wrap_i64 %s)' % src
        t = t0()
        if m == 'sxtw': return W(rn[0], '(i64.extend_i32_s %s)' % s32)
        if m == 'sxtb': v = '(i64.extend8_s (i64.extend_i32_u %s))' % s32
        if m == 'sxth': v = '(i64.extend16_s (i64.extend_i32_u %s))' % s32
        if m == 'uxtb': v = '(i64.and (i64.extend_i32_u %s) (i64.const 255))' % s32
        if m == 'uxth': v = '(i64.and (i64.extend_i32_u %s) (i64.const 65535))' % s32
        return W(rn[0], v if t == 'i64' else '(i32.wrap_i64 %s)' % v)
    if m in ('ubfx', 'sbfx', 'ubfiz', 'sbfiz', 'bfi', 'bfxil'):
        t = t0(); bits = 64 if t == 'i64' else 32; lsb, w = ops[2].imm, ops[3].imm
        src = R(rn[1]); src = src if T(rn[1]) == t else '(i32.wrap_i64 %s)' % src
        mask = (1 << w) - 1
        def c(v):
            v &= (1 << bits) - 1
            return '(%s.const %d)' % (t, v - (1 << bits) if v >> (bits - 1) else v)
        if m == 'ubfx': return W(rn[0], '(%s.and (%s.shr_u %s %s) %s)' % (t, t, src, c(lsb), c(mask)))
        if m == 'sbfx': return W(rn[0], '(%s.shr_s (%s.shl %s %s) %s)' % (t, t, src, c(bits - lsb - w), c(bits - w)))
        if m == 'ubfiz': return W(rn[0], '(%s.shl (%s.and %s %s) %s)' % (t, t, src, c(mask), c(lsb)))
        if m == 'sbfiz': return W(rn[0], '(%s.shl (%s.shr_s (%s.shl %s %s) %s) %s)' % (t, t, t, src, c(bits - w), c(bits - w), c(lsb)))
        if m == 'bfi': return W(rn[0], '(%s.or (%s.and %s %s) (%s.shl (%s.and %s %s) %s))' % (t, t, R(rn[0]), c(~(mask << lsb)), t, t, src, c(mask), c(lsb)))
        if m == 'bfxil': return W(rn[0], '(%s.or (%s.and %s %s) (%s.and (%s.shr_u %s %s) %s))' % (t, t, R(rn[0]), c(~mask), t, t, src, c(lsb), c(mask)))
    if m in ('csel', 'csinc', 'csinv', 'csneg'):
        t = t0(); a = R(rn[1]); b = R(rn[2])
        if m == 'csinc': b = '(%s.add %s (%s.const 1))' % (t, b, t)
        if m == 'csinv': b = '(%s.xor %s (%s.const -1))' % (t, b, t)
        if m == 'csneg': b = '(%s.sub (%s.const 0) %s)' % (t, t, b)
        return W(rn[0], '(select %s %s %s)' % (a, b, cond(i.cc)))
    if m in ('cset', 'csetm'):
        t = t0(); c = cond(i.cc)
        v = '(%s.extend_i32_u %s)' % (t, c) if t == 'i64' else c
        if t == 'i32': v = c
        if m == 'csetm': v = '(%s.sub (%s.const 0) %s)' % (t, t, v)
        return W(rn[0], v)
    if m in ('cinc', 'cneg', 'cinv'):
        t = t0(); a = R(rn[1])
        b = {'cinc': '(%s.add %s (%s.const 1))' % (t, a, t), 'cneg': '(%s.sub (%s.const 0) %s)' % (t, t, a), 'cinv': '(%s.xor %s (%s.const -1))' % (t, a, t)}[m]
        return W(rn[0], '(select %s %s %s)' % (b, a, cond(i.cc)))
    if m in ('clz', 'rbit', 'rev', 'cls'):
        t = t0(); s = R(rn[1])
        if m == 'clz': return W(rn[0], '(%s.clz %s)' % (t, s))
        if m == 'rev': return W(rn[0], '(call $bswap_%s %s)' % (t, s))
        raise NotImplementedError
    # loads / stores
    LD = {'ldr': None, 'ldur': None, 'ldrb': ('load8_u', 1), 'ldurb': ('load8_u', 1), 'ldrh': ('load16_u', 2), 'ldurh': ('load16_u', 2),
          'ldrsb': ('load8_s', 1), 'ldursb': ('load8_s', 1), 'ldrsh': ('load16_s', 2), 'ldursh': ('load16_s', 2), 'ldrsw': ('load32_s', 4), 'ldursw': ('load32_s', 4),
          'ldxr': None, 'ldaxr': None, 'ldar': None, 'ldxrb': ('load8_u', 1), 'ldaxrb': ('load8_u', 1), 'ldarb': ('load8_u', 1)}
    ST = {'str': None, 'stur': None, 'strb': ('store8', 1), 'sturb': ('store8', 1), 'strh': ('store16', 2), 'sturh': ('store16', 2), 'stlr': None, 'stlrb': ('store8', 1)}
    if m in LD or m in ST:
        mo = ops[1]; r = rn[0]
        if mo.type == A.ARM64_OP_IMM: a, wb, wbv = '(i64.add (global.get $base) (i64.const %d))' % mo.imm, None, None
        else: a, wb, wbv = ea(i, mo)
        if r[0] in 'xw': sp_ = (LD.get(m) if m in LD else ST.get(m)); nb = sp_[1] if sp_ else (8 if T(r) == 'i64' else 4)
        else: nb = {'d': 8, 's': 4, 'q': 16}[r[0]]
        pre = '(local.set $t %s)' % a; h = H('(local.get $t)', nb, 1 if m in ST else 0)
        post = W(wb, wbv.replace(a, '(local.get $t)') if False else wbv) if wb else ''
        # compute writeback relative to original base before the load overwrites rt
        if wb: post = '(local.set $t2 %s) ' % wbv; post2 = W(wb, '(local.get $t2)')
        else: post2 = ''
        if r[0] in 'xw':
            t = T(r)
            if m in LD:
                spec = LD[m]
                if spec is None: v = '(%s.load %s)' % (t, h)
                else:
                    if spec[0] == 'load32_s': v = '(i64.load32_s %s)' % h
                    else: v = '(%s.%s %s)' % (t, spec[0], h)
                return pre + ' ' + post + W(r, v) + ' ' + post2
            spec = ST[m]
            v = R(r)
            s = '(%s.store %s %s)' % (t, h, v) if spec is None else '(%s.%s %s %s)' % (t, spec[0], h, v)
            return pre + ' ' + post + s + ' ' + post2
        n = vnum(r); F.vused.add(n)
        if m in LD:
            if r[0] == 'd': v = '(local.set $vl%d (i64.load %s)) (local.set $vh%d (i64.const 0))' % (n, h, n)
            elif r[0] == 's': v = '(local.set $vl%d (i64.load32_u %s)) (local.set $vh%d (i64.const 0))' % (n, h, n)
            elif r[0] == 'q': v = '(local.set $ti %s) (local.set $vl%d (i64.load (local.get $ti))) (local.set $vh%d (i64.load offset=8 (local.get $ti)))' % (h, n, n)
            else: raise NotImplementedError
            return pre + ' ' + post + v + ' ' + post2
        if r[0] == 'd': v = '(i64.store %s (local.get $vl%d))' % (h, n)
        elif r[0] == 's': v = '(i64.store32 %s (local.get $vl%d))' % (h, n)
        elif r[0] == 'q': v = '(local.set $ti %s) (i64.store (local.get $ti) (local.get $vl%d)) (i64.store offset=8 (local.get $ti) (local.get $vh%d))' % (h, n, n)
        else: raise NotImplementedError
        return pre + ' ' + post + v + ' ' + post2
    if m in ('stxr', 'stlxr', 'stxrb', 'stlxrb'):
        mo = ops[2]; a, _, _ = ea(i, mo); t = T(rn[1])
        op = 'store8' if m.endswith('b') else 'store'
        return '(%s.%s %s %s) %s' % (t, op, H(a, 1 if m.endswith('b') else (8 if t == 'i64' else 4), 1), R(rn[1]), W(rn[0], '(i32.const 0)'))
    if m in ('ldp', 'stp', 'ldpsw'):
        mo = ops[2]; a, wb, wbv = ea(i, mo); r1, r2 = rn[0], rn[1]
        s = '(local.set $t %s) ' % a + ('(local.set $t2 %s) ' % wbv if wb else '') + '(local.set $ti %s) ' % H('(local.get $t)', {'x': 16, 'w': 8, 'q': 32, 'd': 16, 's': 8}[r1[0]] if m != 'ldpsw' else 8, 1 if m == 'stp' else 0)
        hh = '(local.get $ti)'
        if r1[0] in 'xw':
            t = T(r1); sz = 8 if t == 'i64' else 4
            if m == 'ldp': s += W(r1, '(%s.load %s)' % (t, hh)) + W(r2, '(%s.load offset=%d %s)' % (t, sz, hh))
            elif m == 'ldpsw': s += W(r1, '(i64.load32_s %s)' % hh) + W(r2, '(i64.load32_s offset=4 %s)' % hh)
            else: s += '(%s.store %s %s) (%s.store offset=%d %s %s)' % (t, hh, R(r1), t, sz, hh, R(r2))
        else:
            n1, n2 = vnum(r1), vnum(r2); F.vused |= {n1, n2}
            if r1[0] == 'q':
                if m == 'ldp': s += '(local.set $vl%d (i64.load %s))(local.set $vh%d (i64.load offset=8 %s))(local.set $vl%d (i64.load offset=16 %s))(local.set $vh%d (i64.load offset=24 %s))' % (n1, hh, n1, hh, n2, hh, n2, hh)
                else: s += '(i64.store %s (local.get $vl%d))(i64.store offset=8 %s (local.get $vh%d))(i64.store offset=16 %s (local.get $vl%d))(i64.store offset=24 %s (local.get $vh%d))' % (hh, n1, hh, n1, hh, n2, hh, n2)
            elif r1[0] == 'd':
                if m == 'ldp': s += '(local.set $vl%d (i64.load %s))(local.set $vh%d (i64.const 0))(local.set $vl%d (i64.load offset=8 %s))(local.set $vh%d (i64.const 0))' % (n1, hh, n1, n2, hh, n2)
                else: s += '(i64.store %s (local.get $vl%d))(i64.store offset=8 %s (local.get $vl%d))' % (hh, n1, hh, n2)
            else: raise NotImplementedError
        if wb: s += W(wb, '(local.get $t2)')
        return s
    # branches
    if m == 'b': return goto(ops[0].imm, cur_k)
    if m.startswith('b.'): return '(if %s (then %s))' % (cond(i.cc), goto(ops[0].imm, cur_k))
    if m in ('cbz', 'cbnz'):
        t = t0(); c = '(%s.%s %s)' % (t, 'eqz' if m == 'cbz' else 'ne', R(rn[0]) + ('' if m == 'cbz' else ' (%s.const 0)' % t))
        return '(if %s (then %s))' % (c, goto(ops[1].imm, cur_k))
    if m in ('tbz', 'tbnz'):
        bit = ops[1].imm; v = R(rn[0]); t = t0()
        c = '(%s.and (%s.shr_u %s (%s.const %d)) (%s.const 1))' % (t, t, v, t, bit, t)
        c = '(%s.eqz %s)' % (t, c) if m == 'tbz' else ('(i32.wrap_i64 %s)' % c if t == 'i64' else c)
        return '(if %s (then %s))' % (c, goto(ops[2].imm, cur_k))
    if m == 'bl' and ops[0].imm in SJ and not os.environ.get('NOEH'):
        F.used |= {'x30', 'x0'} | set(SJSAVE); F.sjsites.append(F.bidx[i.address + 4])
        snap = ''.join('(local.set $sj_%s (local.get $%s))' % (r, r) for r in SJSAVE)
        return '(local.set $sjb (local.get $x0)) (local.set $sjsite (i32.const %d)) (local.set $x0 (i64.const 0)) %s' % (F.bidx[i.address + 4], snap)
    if m == 'bl':
        F.used.add('x30')
        if os.environ.get('ABI') and ops[0].imm in funcs: L, RL = '@SYNCOUTA@', '@SYNCINA@'
        return '(local.set $x30 (i64.add (global.get $base) (i64.const %d))) %s %s %s @EPCHK@' % (i.address + 4, L, callto(ops[0].imm), RL)
    if m == 'blr':
        F.used.add('x30')
        return '(local.set $t %s) (local.set $x30 (i64.add (global.get $base) (i64.const %d))) %s (call $dispatch (local.get $t)) %s @EPCHK@' % (R(rn[0]), i.address + 4, '@SYNCOUTA@' if os.environ.get('ABI') == '2' else L, '@SYNCINA@' if os.environ.get('ABI') == '2' else RL)
    if m == 'br':
        stats['br_reg'] += 1
        if F.dense:
            return '(local.set $t %s) (if (i64.lt_u (i64.sub (i64.sub (local.get $t) (global.get $base)) (i64.const %d)) (i64.const %d)) (then (local.set $lbl (i32.wrap_i64 (i64.shr_u (i64.sub (i64.sub (local.get $t) (global.get $base)) (i64.const %d)) (i64.const 2)))) (br $L))) %s (return_call $dispatch (local.get $t))' % (R(rn[0]), F.addr, F.end - F.addr, F.addr, L)
        if F.ind and not os.environ.get('NOIND'):
            return '(local.set $t %s) (if (i64.lt_u (i64.sub (i64.sub (local.get $t) (global.get $base)) (i64.const %d)) (i64.const %d)) (then (local.set $lbl (i32.sub (i32.load (i32.add (global.get $imap) (i32.wrap_i64 (i64.shl (i64.shr_u (i64.sub (i64.sub (local.get $t) (global.get $base)) (i64.const %d)) (i64.const 2)) (i64.const 2))))) (i32.const 1))) (if (i32.ge_s (local.get $lbl) (i32.const 0)) (then (br $L))))) %s (return_call $dispatch (local.get $t))' % (R(rn[0]), F.addr, F.end - F.addr, TBASE, L)
        return '(local.set $t %s) %s (return_call $dispatch (local.get $t))' % (R(rn[0]), L)
    if m == 'ret': return ('@SYNCRET@' if os.environ.get('ABI') == '2' else L) + ' (return)'
    if m == 'svc': return L + ' (call $svc) ' + RL + ' @EPCHK@'
    if m == 'mrs':
        if 'tpidr_el0' in i.op_str: return W(rn[0], '(global.get $tpidr)')
        raise NotImplementedError
    if m == 'msr':
        if 'tpidr_el0' in i.op_str: return '(global.set $tpidr %s)' % R(rn[1])
        raise NotImplementedError
    # FP scalar
    if m in ('fadd', 'fsub', 'fmul', 'fdiv', 'fmin', 'fmax', 'fnmul') and rn[0][0] in 'ds':
        t = 'f64' if rn[0][0] == 'd' else 'f32'; op = {'fnmul': 'mul', 'fmin': 'min', 'fmax': 'max'}.get(m, m[1:])
        v = '(%s.%s %s %s)' % (t, op, VR(rn[1], 0), VR(rn[2], 0))
        if m == 'fnmul': v = '(%s.neg %s)' % (t, v)
        return VW(rn[0], v)
    if m in ('fmadd', 'fmsub', 'fnmadd', 'fnmsub'):
        t = 'f64' if rn[0][0] == 'd' else 'f32'; stats['fma_unfused'] += 1
        p = '(%s.mul %s %s)' % (t, VR(rn[1], 0), VR(rn[2], 0)); c = VR(rn[3], 0)
        pass
        if os.environ.get('FMA') == 'relaxed' and t == 'f64':
            fm = lambda x, y, z: '(f64x2.extract_lane 0 (f64x2.relaxed_fma (f64x2.splat %s) (f64x2.splat %s) (f64x2.splat %s)))' % (x, y, z)
            x, y = VR(rn[1], 0), VR(rn[2], 0)
            v = {'fmadd': fm(x, y, c), 'fmsub': fm('(f64.neg %s)' % x, y, c), 'fnmadd': '(f64.neg %s)' % fm(x, y, c), 'fnmsub': fm(x, y, '(f64.neg %s)' % c)}[m]
            return VW(rn[0], v)
        v = {'fmadd': '(%s.add %s %s)' % (t, c, p), 'fmsub': '(%s.sub %s %s)' % (t, c, p), 'fnmadd': '(%s.neg (%s.add %s %s))' % (t, t, c, p), 'fnmsub': '(%s.sub %s %s)' % (t, p, c)}[m]
        return VW(rn[0], v)
    if m in ('fsqrt', 'fneg', 'fabs') and rn[0][0] in 'ds':
        t = 'f64' if rn[0][0] == 'd' else 'f32'
        return VW(rn[0], '(%s.%s %s)' % (t, m[1:], VR(rn[1], 0)))
    if m == 'fmov':
        a, b = rn[0], rn[1] if len(rn) > 1 else None
        if ops[1].type == A.ARM64_OP_FP:
            t = 'f64' if a[0] == 'd' else 'f32'; return VW(a, '(%s.const %r)' % (t, ops[1].fp))
        if a[0] in 'ds' and b[0] in 'xw':
            n = vnum(a); F.vused.add(n); v = R(b)
            return '(local.set $vl%d %s) (local.set $vh%d (i64.const 0))' % (n, v if T(b) == 'i64' else '(i64.extend_i32_u %s)' % v, n)
        if a[0] in 'xw' and b[0] in 'ds':
            n = vnum(b); F.vused.add(n); v = '(local.get $vl%d)' % n
            return W(a, v if T(a) == 'i64' else '(i32.wrap_i64 %s)' % v)
        if a[0] == b[0] and a[0] in 'ds':
            return VW(a, VR(b, 0))
        raise NotImplementedError
    if m in ('scvtf', 'ucvtf') and rn[1][0] in 'xw':
        t = 'f64' if rn[0][0] == 'd' else 'f32'; it = T(rn[1])
        return VW(rn[0], '(%s.convert_%s_%s %s)' % (t, it, 's' if m == 'scvtf' else 'u', R(rn[1])))
    if m in ('scvtf', 'ucvtf') and rn[1][0] in 'ds' and rn[0][0] == rn[1][0]:
        n = vnum(rn[1]); F.vused.add(n); t = 'f64' if rn[0][0] == 'd' else 'f32'; it = 'i64' if t == 'f64' else 'i32'
        v = '(local.get $vl%d)' % n if it == 'i64' else '(i32.wrap_i64 (local.get $vl%d))' % n
        return VW(rn[0], '(%s.convert_%s_%s %s)' % (t, it, 's' if m == 'scvtf' else 'u', v))
    if m in ('fcvtzs', 'fcvtzu') and rn[0][0] in 'xw':
        t = T(rn[0]); ft = 'f64' if rn[1][0] == 'd' else 'f32'
        return W(rn[0], '(%s.trunc_sat_%s_%s %s)' % (t, ft, 's' if m == 'fcvtzs' else 'u', VR(rn[1], 0)))
    if m == 'fcvt':
        a, b = rn[0], rn[1]
        if a[0] == 'd' and b[0] == 's': return VW(a, '(f64.promote_f32 %s)' % VR(b, 0))
        if a[0] == 's' and b[0] == 'd': return VW(a, '(f32.demote_f64 %s)' % VR(b, 0))
        raise NotImplementedError
    if m in ('fcmp', 'fcmpe'):
        t = 'f64' if rn[0][0] == 'd' else 'f32'; a = VR(rn[0], 0)
        b = '(%s.const 0)' % t if ops[1].type == A.ARM64_OP_FP else VR(rn[1], 0)
        flag[0] = None
        return '(local.set $fk (i32.const 6)) (local.set $fr (i64.extend_i32_u (call $fcmp_%s %s %s)))' % (t, a, b)
    if m in ('cnt',) and ops[0].vas == ops[1].vas:
        n0, n1 = vnum(rn[0]), vnum(rn[1]); F.vused |= {n0, n1}
        return '(local.set $vl%d (call $cnt8 (local.get $vl%d))) (local.set $vh%d (i64.const 0))' % (n0, n1, n0)
    if m == 'addv' and rn[0][0] == 'b':
        n0, n1 = vnum(rn[0]), vnum(rn[1]); F.vused |= {n0, n1}
        return '(local.set $vl%d (call $addv8 (local.get $vl%d))) (local.set $vh%d (i64.const 0))' % (n0, n1, n0)
    if m == 'movi' and ops[1].type == A.ARM64_OP_IMM and ops[1].imm == 0:
        n0 = vnum(rn[0]); F.vused.add(n0)
        return '(local.set $vl%d (i64.const 0)) (local.set $vh%d (i64.const 0))' % (n0, n0)
    return None

# ---------- assemble module
fbodies = []; INDMAP = []
HOT = set(int(x, 16) for x in json.load(open(os.environ['HOTSET']))) if os.environ.get('HOTSET') else None
ncold = 0
for a in sorted(funcs):
    n, sz = funcs[a]
    if HOT is not None and (a - TBASE) not in HOT and not ((SEMOK and n in SEMF) or a in SJ or a in LJ):  # cold (never executed in the profile): stub that reports its pc
        ncold += 1; fbodies.append('(func $f%x (call $untr (i64.add (global.get $base) (i64.const %d))) (unreachable))\n' % (a, a)); continue
    b = tr_func(a, n, sz)
    if os.environ.get('HOTREC'):
        st = ' (i32.store8 (i32.add (global.get $hotb) (i32.const %d)) (i32.const 1))\n' % ((a - TBASE) >> 2)
        b = b.replace('(local $fu i32)\n', '(local $fu i32)\n' + st, 1) if '(local $fu i32)\n' in b else b
    fbodies.append(b)
stats['cold_stubbed'] = ncold
txt = '\n'.join(fbodies).replace('(nop_i64 (local.get $fr))', '(local.get $fr)')
fl = sorted(funcs)
tbl = ' '.join('$f%x' % a for a in fl)
# function-entry map: guest pc -> table index (+1), dense over text
pcmap2 = None
pcmap = ''.join('(i32.store offset=%d (global.get $pmap) (i32.add (global.get $toff) (i32.const %d)))' % (((a - TBASE) >> 2) * 4, k) for k, a in enumerate(fl))
GLOB = ''.join('(import "r" "x%d" (global $gx%d (mut i64)))' % (k, k) for k in range(31)) + '(import "r" "sp" (global $gsp (mut i64)))' + \
    ''.join('(import "r" "vl%d" (global $gvl%d (mut i64)))(import "r" "vh%d" (global $gvh%d (mut i64)))' % (k, k, k, k) for k in range(32)) + '(import "r" "tpidr" (global $tpidr (mut i64)))' + \
    '(import "r" "nzcv" (global $gnzcv (mut i32)))(import "r" "ljval" (global $ljval (mut i64)))(import "r" "lj" (tag $lj (param i64)))' + \
    ('(import "m" "hotb" (global $hotb i32))' if os.environ.get('HOTREC') else '') + '(import "m" "base" (global $base i64))(import "m" "pmap" (global $pmap i32))(import "m" "imap" (global $imap i32))(import "env" "xcall" (func $xcall (param i64)))(import "env" "tbl" (table $T 1 funcref))(import "m" "toff" (global $toff i32))(import "m" "gmap" (global $gmap i32))'
if MODEL == 'D':
    pass
if MODEL == 'C': MODEL_EA = 'B'
else: MODEL_EA = MODEL
if MODEL_EA in ('P0', 'P1', 'P2', 'P3'):
    EA = '''(import "env" "pf" (func $pf (param i32 i32)))
 (import "env" "strad" (func $strad (param i64 i32 i32) (result i32)))
 (import "env" "flush" (func $flush))
 (global $epoch (export "epoch") (mut i32) (i32.const 1))
 (global $pend (export "pend") (mut i32) (i32.const 0))
 (global $nacc (export "nacc") (mut i64) (i64.const 0))
 (global $nxl (export "nxl") (mut i64) (i64.const 0))
 (global $xcb (mut i64) (i64.const 0)) (global $xcbw (mut i64) (i64.const 0)) (global $xd (mut i64) (i64.const 0))
 (global $spep (mut i32) (i32.const 0)) (global $spcb (mut i64) (i64.const 0x4000000000000000)) (global $spcw (mut i64) (i64.const 0x4000000000000000)) (global $spd (mut i64) (i64.const 0))
 (func $xl (param $va i64) (param $n i32) (param $w i32) (result i32) (local $p i32) (local $e i32) (local $o i32) (local $need i32)
  %s
  (if (global.get $pend) (then (call $flush)))
  (if (i64.ge_u (local.get $va) (i64.const 0x40000000)) (then (call $fault (local.get $va)) (unreachable)))
  (local.set $o (i32.and (i32.wrap_i64 (local.get $va)) (i32.const 4095)))
  (if (i32.gt_u (i32.add (local.get $o) (local.get $n)) (i32.const 4096)) (then
    (global.set $xcb (i64.const 0x4000000000000000)) (global.set $xcbw (i64.const 0x4000000000000000))
    (return (call $strad (local.get $va) (local.get $n) (local.get $w)))))
  (local.set $p (i32.shl (i32.wrap_i64 (i64.shr_u (local.get $va) (i64.const 12))) (i32.const 2)))
  (local.set $e (i32.load offset=4194304 (local.get $p)))
  (local.set $need (select (i32.const 3) (i32.const 1) (local.get $w)))
  (if (i32.ne (i32.and (local.get $e) (local.get $need)) (local.get $need)) (then
    (call $pf (i32.shr_u (local.get $p) (i32.const 2)) (local.get $w)) (local.set $e (i32.load offset=4194304 (local.get $p)))))
  (global.set $xcb (i64.and (local.get $va) (i64.const -4096)))
  (global.set $xd (i64.sub (i64.extend_i32_u (i32.and (local.get $e) (i32.const -4096))) (global.get $xcb)))
  (global.set $xcbw (select (global.get $xcb) (i64.const 0x4000000000000000) (i32.and (local.get $e) (i32.const 2))))
  (i32.add (i32.and (local.get $e) (i32.const -4096)) (local.get $o)))''' % ('(global.set $nxl (i64.add (global.get $nxl) (i64.const 1)))' if COUNT else '')
elif MODEL_EA == 'D':
    EA = '(global $base (mut i32) (i32.const 0)) (func $ea (param $a i64) (result i32) (i32.add (global.get $base) (i32.and (i32.wrap_i64 (local.get $a)) (i32.const 0x1fffffff))))'
elif MODEL_EA == 'A':
    EA = '(func $ea (param $a i64) (result i32) (i32.and (i32.wrap_i64 (local.get $a)) (i32.const %s)))' % os.environ.get('MASK', '-1')
else:
    # direct-mapped 4096-entry data TLB at 0x200000 (16 B: tag, add); page table at 0x400000 (u32 host page base per guest page, guest < 4 GiB)
    EA = '''(func $ea (param $a i64) (result i32) (local $e i32)
  (local.set $e (i32.add (i32.const 0x200000) (i32.shl (i32.and (i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const 12))) (i32.const 4095)) (i32.const 4))))
  (if (i64.ne (i64.load (local.get $e)) (i64.shr_u (local.get $a) (i64.const 12))) (then (call $tlbmiss (local.get $a) (local.get $e))))
  (i32.wrap_i64 (i64.add (i64.load offset=8 (local.get $e)) (local.get $a))))
(func $tlbmiss (param $a i64) (param $e i32) (local $p i32) (local $hp i32)
  (local.set $p (i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const 12))))
  (if (i64.ge_u (local.get $a) (i64.const 0x100000000)) (then (call $fault (local.get $a)) (unreachable)))
  (local.set $hp (i32.load (i32.add (i32.const 0x400000) (i32.shl (local.get $p) (i32.const 2)))))
  (if (i32.eqz (local.get $hp)) (then (call $fault (local.get $a)) (unreachable)))
  (i64.store (local.get $e) (i64.extend_i32_u (local.get $p)))
  (i64.store offset=8 (local.get $e) (i64.sub (i64.extend_i32_u (local.get $hp)) (i64.shl (i64.extend_i32_u (local.get $p)) (i64.const 12)))))
(func $eadelta (param $a i64) (result i64) (local $e i32)
  (local.set $e (i32.add (i32.const 0x200000) (i32.shl (i32.and (i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const 12))) (i32.const 4095)) (i32.const 4))))
  (if (i64.ne (i64.load (local.get $e)) (i64.shr_u (local.get $a) (i64.const 12))) (then (call $tlbmiss (local.get $a) (local.get $e))))
  (i64.load offset=8 (local.get $e)))'''
RT = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'rt.wat')).read()
mod = '''(module
 (import "env" "mem" (memory @MEMPAGES@))
 (import "env" "svc" (func $svc))
 (import "env" "untr" (func $untr (param i64)))
 (import "env" "fault" (func $fault (param i64)))
 (import "env" "preempt" (func $preempt))
 (import "env" "cntvct" (func $cntvct (result i64)))
 (global $fuel (export "fuel") (mut i32) (i32.const 1000000))
 %s
 (export "nf%d" (global $fuel)) (elem (global.get $toff) func %s)
 (type $vv (func))
 %s
 %s
 (func $dispatch (param $pc i64) (local $i i32)
   (if (i64.ge_u (i64.sub (i64.sub (local.get $pc) (global.get $base)) (i64.const %d)) (i64.const %d)) (then
     ;; other module: global page map gives (pmap - text_lo) of the owning module; 0 = not yet instantiated -> JS xcall
     (if (i64.ge_u (local.get $pc) (i64.const @PCLIM@)) (then (return_call $xcall (local.get $pc))))
     (local.set $i (i32.load (i32.add (global.get $gmap) (i32.shl (i32.wrap_i64 (i64.shr_u (local.get $pc) (i64.const 12))) (i32.const 2)))))
     (if (i32.eqz (local.get $i)) (then (return_call $xcall (local.get $pc))))
     (local.set $i (i32.load (i32.add (local.get $i) (i32.and (i32.wrap_i64 (local.get $pc)) (i32.const -4)))))
     (if (i32.eqz (local.get $i)) (then (call $untr (local.get $pc)) (unreachable)))
     (return_call_indirect $T (type $vv) (local.get $i))))
   (local.set $i (i32.load (i32.add (global.get $pmap) (i32.wrap_i64 (i64.shl (i64.shr_u (i64.sub (i64.sub (local.get $pc) (global.get $base)) (i64.const %d)) (i64.const 2)) (i64.const 2))))))
   (if (i32.eqz (local.get $i)) (then (call $untr (local.get $pc)) (unreachable)))
   (return_call_indirect $T (type $vv) (local.get $i)))
 (func (export "init") %s @INDMAP@)
 (func (export "run") (call $dispatch (i64.add (global.get $base) (i64.const %d)))) (func (export "dispatch") (param i64) (call $dispatch (local.get 0)))
%s)
''' % (GLOB, len(fl) + 1, tbl, EA, RT, TBASE, TSIZE, TBASE, pcmap, entry, txt)
mod = mod.replace('@INDMAP@', ''.join('(i32.store offset=%d (global.get $imap) (i32.const %d))' % (((a - TBASE) >> 2) * 4, k + 1) for a, k in INDMAP))
mod = mod.replace('@MEMPAGES@', os.environ.get('MEMPAGES', '8192')).replace('@PCLIM@', str(int(os.environ.get('MASK', '0x3fffffff'), 16) + 1))
open(OUT, 'w').write(mod)
json.dump({'func_sources': src, 'first_func': min(funcs) - TBASE, 'funcs': len(funcs), 'untranslated': untrans, 'stats': stats, 'text_bytes': TSIZE}, open(OUT + '.json', 'w'), indent=1)
print(json.dumps({'funcs': len(funcs), 'untranslated': sum(untrans.values()), 'ops': untrans.most_common(), 'stats': stats}))
