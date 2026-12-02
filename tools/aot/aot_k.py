# aarch64 static ELF -> wasm (wat) AOT translator spike.  usage: aot.py ELF OUT.wat MODEL(A|B)
import sys, os, re, struct, collections, json
import capstone
from capstone import arm64 as A
ELF, OUT, MODEL = sys.argv[1], sys.argv[2], sys.argv[3]
CUR = [None]
STW = ('st', 'swp', 'cas', 'ldadd', 'ldclr', 'ldset', 'ldeor', 'ldsmax', 'ldsmin', 'ldumax', 'ldumin')
d = open(ELF, 'rb').read()
shoff = struct.unpack_from('<Q', d, 0x28)[0]
shentsize, shnum, shstrndx = struct.unpack_from('<HHH', d, 0x3a)
secs = [struct.unpack_from('<IIQQQQIIQQ', d, shoff + i * shentsize) for i in range(shnum)]
def cstr(off): return d[off:d.index(b'\0', off)].decode()
sname = lambda s: cstr(secs[shstrndx][4] + s[0])
S = {sname(s): s for s in secs}
text = S['.text']; TBASE, TOFF, TSIZE = text[3], text[4], text[5]
symtab = S.get('.symtab') or S['.dynsym']; strt = secs[symtab[6]]
funcs = {}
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
# also asm labels without type (e.g. _start): add any symbol in text not inside a function
md = capstone.Cs(capstone.CS_ARCH_ARM64, capstone.CS_MODE_ARM); md.detail = True; md.skipdata = True
insns = {i.address: i for i in md.disasm(d[TOFF:TOFF + TSIZE], TBASE)}
entry = struct.unpack_from('<Q', d, 0x18)[0]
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

GPR = ['x%d' % i for i in range(31)] + ['sp']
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

def asz(i):  # bytes touched by a load/store (16 if unknown: conservative)
    m = i.mnemonic
    try:
        r = canon(md.reg_name(i.operands[1 if m.startswith(('stxr', 'stlxr')) else 0].reg))
    except Exception: return 16
    if m == 'ldpsw': return 8
    if m.endswith('sw'): return 4
    if m.endswith('b') and m not in ('sub',): return 1
    if m.endswith('h'): return 2
    rs = {'x': 8, 'w': 4, 'q': 16, 'd': 8, 's': 4, 'h': 2, 'b': 1}.get(r[0], 16) if r not in ('sp', 'wsp', 'xzr', 'wzr') else (4 if r[0] == 'w' else 8)
    return 2 * rs if m in ('ldp', 'stp', 'ldnp', 'stnp') else rs
def tr_func(addr, name, size):
    F = Fn(); end = addr + size
    body_insns = [insns[a] for a in range(addr, end, 4) if a in insns]
    # leaders
    lead = {addr}
    for i in body_insns:
        m = i.mnemonic
        if m in ('b', 'cbz', 'cbnz', 'tbz', 'tbnz') or m.startswith('b.'):
            t = i.operands[-1].imm
            if addr <= t < end: lead.add(t)
            lead.add(i.address + 4)
        if m in ('ret', 'br', 'svc') or (MODEL == 'K' and m in ('bl', 'blr')): lead.add(i.address + 4)
    has_br = any(i.mnemonic == 'br' for i in body_insns)
    ind = sorted(x for x in DPTR if addr < x < end and x in insns)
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
    for a_, k_ in bidx.items(): LEADMAP[a_] = (addr, k_)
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
        m = mo.mem; base = canon(md.reg_name(m.base)); b = R(base); cache[0] = 's' if base == 'sp' else 'g'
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
    cache = ['g']
    def H(a):  # -> i32 host addr
        if MODEL == 'K':
            w = CUR[0].mnemonic.startswith(STW)
            if os.environ.get('KMEM', 'inline') == 'call': return '(call $ea%s %s (i64.const %d))' % ('w' if w else 'r', a, CUR[0].address)
            # inline fast path (translator v2's P0 lesson): kwemu's data TLB entry at idx(a) must hold the page of the access's
            # LAST byte, so one compare rejects both a miss and a page straddle (idx(a) never holds the next page's tag)
            sz = asz(CUR[0]); off = 18184 if w else 1800
            if os.environ.get('KMEM') == 'callx': return '(call $eax%s %s (i64.const %d) (i32.const %d))' % ('w' if w else 'r', a, CUR[0].address, sz)
            last = '(local.get $ta)' if sz == 1 else '(i64.add (local.get $ta) (i64.const %d))' % (sz - 1)
            fast = ('(block $ok (result i32) (local.set $ta %s) (local.set $te (i32.add (local.get $cpu) (i32.and (i32.wrap_i64 (i64.shr_u (local.get $ta) (i64.const 8))) (i32.const 16368)))) '
                    '(drop (br_if $ok (i32.wrap_i64 (i64.add (i64.load offset=%d (local.get $te)) (local.get $ta))) (i64.eq (i64.load offset=%d (local.get $te)) (i64.shr_u %s (i64.const 12))))) ') % (a, off + 8, off, last)
            slow = '(call $eas (local.get $ta) (i64.const %d) (i32.const %d) (i32.const %d))' % (CUR[0].address, sz, int(w))
            if os.environ.get('NOTRY'):  # a fault comes back as $gflt; this frame exits itself
                slow = '(local.set $ti2 %s) (if (global.get $gflt) (then (global.set $gflt (i32.const 0)) (local.set $xpc (i64.const %d)) (br $XB))) (local.get $ti2)' % (slow, CUR[0].address)
            return fast + slow + ')'
        if MODEL != 'C': return '(call $ea %s)' % a
        c = cache[0]; stats['ea_' + c] += 1
        return '(block (result i32) (local.set $ta %s) (if (i64.ne (i64.shr_u (local.get $ta) (i64.const 12)) (local.get $lp%s)) (then (local.set $ld%s (call $eadelta (local.get $ta))) (local.set $lp%s (i64.shr_u (local.get $ta) (i64.const 12))))) (i32.wrap_i64 (i64.add (local.get $ta) (local.get $ld%s))))' % (a, c, c, c, c)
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
            if MODEL == 'K' and not os.environ.get('NOIRQ'): fuel = '(global.set $steps (i32.add (global.get $steps) (i32.const 1))) (if (i32.load (i32.wrap_i64 (global.get $girqp))) (then (call $exit (i64.const %d)) (unreachable))) ' % t
            return fuel + '(local.set $lbl (i32.const %d)) (br $L)' % k
        # tail jump outside function
        if t in funcs: return '@SYNCOUT@ (call $f%x%s) (return)' % (t, ' (i32.const 0)' if MODEL == 'K' else '')
        return '(call $exit (i64.const %d)) (unreachable)' % t
    def callto(t):
        if t in funcs: return '(call $f%x%s)' % (t, ' (i32.const 0)' if MODEL == 'K' else '')
        return '(call $dispatch (i64.const %d))' % t
    cur_k = 0
    for i in body_insns:
        CUR[0] = i
        a = i.address
        if a in bidx:
            k = bidx[a]
            if k > 0: out.append(') ;; E%d\n' % k)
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
            s = '(call $exit (i64.const %d)) (unreachable)' % a
        out.append('    ;; %x %s %s\n    %s\n' % (a, m, i.op_str, s))
        nxt = a + 4
        if nxt in bidx and not (m in ('b', 'ret', 'br') or s.endswith('(unreachable)')):
            pass  # fallthrough into next block: natural
    n = len(lead)
    regs = sorted(F.used); vregs = sorted(F.vused)
    inval = ('(local.set $lps (i64.const -1))(local.set $lpg (i64.const -1))' if MODEL == 'C' else '') + ('(local.set $fu (global.get $fuel))' if os.environ.get('FUEL') else '')
    sync_in = inval + ''.join('(local.set $%s (global.get $g%s))' % (r, r) for r in regs) + ''.join('(local.set $vl%d (global.get $gvl%d))(local.set $vh%d (global.get $gvh%d))' % (v, v, v, v) for v in vregs)
    sync_out = ('(global.set $fuel (local.get $fu))' if os.environ.get('FUEL') else '') + ''.join('(global.set $g%s (local.get $%s))' % (r, r) for r in regs) + ''.join('(global.set $gvl%d (local.get $vl%d))(global.set $gvh%d (local.get $vh%d))' % (v, v, v, v) for v in vregs)
    if MODEL == 'K': sync_in += '(local.set $fk (i32.const 6))(local.set $fr (i64.extend_i32_u (global.get $gnzcv)))'
    # ABI=2 (translator v2, adapted to exits that resume in kwemu): a call flushes the argument registers, x19-x30, sp and
    # v0-v15 (the callee may store its callee-saved registers to the guest stack, and an exit resumes from that stack), and
    # reloads only caller-saved x0-x18 and v0-v7/v16-v31; the callee loads arguments + callee-saved (x19-x30, sp, v0-v15)
    # at entry 0 and returns only x0-x7 and v0-v7 (a frame entered mid-function by f returns everything). x9-x18 and v16-v31 are dead across a call under AAPCS.
    GS = lambda r: '(global.set $g%s (local.get $%s))' % (r, r); LS = lambda r: '(local.set $%s (global.get $g%s))' % (r, r)
    VS = lambda v: '(global.set $gvl%d (local.get $vl%d))(global.set $gvh%d (local.get $vh%d))' % (v, v, v, v)
    VL = lambda v: '(local.set $vl%d (global.get $gvl%d))(local.set $vh%d (global.get $gvh%d))' % (v, v, v, v)
    xn = lambda r: 99 if r == 'sp' else int(r[1:])
    out_a = ''.join(GS(r) for r in regs if not 9 <= xn(r) <= 18) + ''.join(VS(v) for v in vregs if v < 16)
    in_a = ''.join(LS(r) for r in regs if xn(r) <= 18) + ''.join(VL(v) for v in vregs if not 8 <= v < 16)
    ret_a = ''.join(GS(r) for r in regs if xn(r) <= 7) + ''.join(VS(v) for v in vregs if v < 8)
    ent_a = ''.join(LS(r) for r in regs if not 9 <= xn(r) <= 18) + ''.join(VL(v) for v in vregs if v < 16)
    bodytxt = ''.join(out).replace('@SYNCOUTA@', out_a).replace('@SYNCINA@', in_a).replace('@SYNCRET@', '(if (local.get $entry) (then @SYNCOUT@) (else ' + ret_a + '))' if MODEL == 'K' else ret_a).replace('@SYNCOUT@', sync_out).replace('@SYNCIN@', sync_in)
    if os.environ.get('ABI') == '2' and MODEL == 'K': sync_in = '(if (local.get $entry) (then ' + sync_in + ') (else ' + ent_a + '))'

    locs = ''.join('(local $%s i64)' % r for r in regs) + ''.join('(local $vl%d i64)(local $vh%d i64)' % (v, v) for v in vregs)
    if MODEL == 'K': locs = '(param $entry i32)' + locs
    head = '(func $f%x ;; %s\n  %s (local $lbl i32)(local $fa i64)(local $fb i64)(local $fr i64)(local $fk i32)(local $t i64)(local $t2 i64)(local $ti i32)(local $ta i64)(local $lps i64)(local $lpg i64)(local $lds i64)(local $ldg i64)(local $fu i32)(local $te i32)(local $cpu i32)(local $ti2 i32)(local $xpc i64)\n  %s\n' % (addr, name, locs, ("(local.set $cpu (i32.wrap_i64 (global.get $gcpu)))" if MODEL == 'K' else '') + sync_in)
    disp = '(br_table %s (local.get $lbl))' % ' '.join('$E%d' % k for k in range(n))
    opens = ''.join('(block $E%d ' % k for k in range(n - 1, -1, -1))
    if MODEL == 'K':
        head += '(local.set $lbl (local.get $entry)) (global.set $steps (i32.add (global.get $steps) (i32.const 1)))'
        if os.environ.get('NOTRY'):
            # no try per frame (a catch that reads locals keeps every local in a stack slot across every call): the exiting
            # frame writes back its own registers and throws; outer frames flushed theirs before the call
            bodytxt = re.sub(r'\(call \$exit (\(i64\.const -?\d+\))\) \(unreachable\)', r'(local.set $xpc \1) (br $XB)', bodytxt)
            txt = head + '  (block $XB (loop $L ' + opens + disp + ') ;; E0\n' + bodytxt + '\n  ' + sync_out + ' (return))) ' + sync_out + ' (global.set $gnzcv (call $nzcv (local.get $fk) (local.get $fa) (local.get $fb) (local.get $fr))) (global.set $synced (i32.const 1)) (global.set $epc (local.get $xpc)) (throw $exit))\n'
        else:
          txt = head + '  (try $T (do (loop $L ' + opens + disp + ') ;; E0\n' + bodytxt + '\n  ' + sync_out + ' (return))) (catch $exit (if (i32.eqz (global.get $synced)) (then ' + sync_out + ' (global.set $gnzcv (call $nzcv (local.get $fk) (local.get $fa) (local.get $fb) (local.get $fr))) (global.set $synced (i32.const 1)))) (rethrow $T))))\n'
    else: txt = head + '  (loop $L ' + opens + disp + ') ;; E0\n' + bodytxt + '\n  ' + sync_out + ' (return)))\n'
    # note: the final ')' after body closes E(n-1)... structure: opens n blocks; E0 closed after disp; each subsequent leader closes one.
    return txt

def cmpfl(i, m, ops, rn, R, T, shifted, setflags, sub):
    t = T(rn[0]); a = R(rn[0]); b = shifted(ops[1], t)
    return '(local.set $t (%s)) ' % 'i64.const 0' + setflags('sub' if sub else 'add', t, a, b, '(%s.%s %s %s)' % (t, 'sub' if sub else 'add', a, b))

def emit(i, m, ops, rn, R, W, T, VR, VW, shifted, ea, H, setflags, cond, goto, callto, cur_k, flag, F):
    L = '@SYNCOUT@'; RL = '@SYNCIN@'
    def t0(): return T(rn[0])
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
            if q: v = '(call %s (i64.or (i64.shl %s (i64.const 8)) (call %s (local.get $vh%d))))' % (f, v, f, b)
            return '(local.set $vl%d %s) (local.set $vh%d (i64.const 0))' % (a, v, a)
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
    if m in ('adrp', 'adr'): return W(rn[0], '(i64.const %d)' % ops[1].imm)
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
        mo = ops[1]; a, wb, wbv = ea(i, mo); r = rn[0]
        pre = '(local.set $t %s)' % a; h = H('(local.get $t)')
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
        return '(%s.%s %s %s) %s' % (t, op, H(a), R(rn[1]), W(rn[0], '(i32.const 0)'))
    if m in ('ldp', 'stp', 'ldpsw'):
        mo = ops[2]; a, wb, wbv = ea(i, mo); r1, r2 = rn[0], rn[1]
        s = '(local.set $t %s) ' % a + ('(local.set $t2 %s) ' % wbv if wb else '') + '(local.set $ti %s) ' % H('(local.get $t)')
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
    if m == 'bl':
        F.used.add('x30')
        if os.environ.get('ABI') == '2': L, RL = '@SYNCOUTA@', '@SYNCINA@'
        return '(local.set $x30 (i64.const %d)) %s %s %s' % (i.address + 4, L, callto(ops[0].imm), RL)
    if m == 'blr':
        F.used.add('x30')
        if os.environ.get('ABI') == '2': L, RL = '@SYNCOUTA@', '@SYNCINA@'
        return '(local.set $t %s) (local.set $x30 (i64.const %d)) %s (call $dispatch (local.get $t)) %s' % (R(rn[0]), i.address + 4, L, RL)
    if m == 'br':
        stats['br_reg'] += 1
        if F.dense:
            return '(local.set $t %s) (if (i64.lt_u (i64.sub (local.get $t) (i64.const %d)) (i64.const %d)) (then (local.set $lbl (i32.wrap_i64 (i64.shr_u (i64.sub (local.get $t) (i64.const %d)) (i64.const 2)))) (br $L))) %s (call $dispatch (local.get $t)) (return)' % (R(rn[0]), F.addr, F.end - F.addr, F.addr, L)
        if F.ind and not os.environ.get('NOIND'):
            return '(local.set $t %s) (if (i64.lt_u (i64.sub (local.get $t) (i64.const %d)) (i64.const %d)) (then (local.set $lbl (i32.sub (i32.load @PM@ (i32.add (i32.const @IND@) (i32.wrap_i64 (i64.shl (i64.shr_u (i64.sub (local.get $t) (i64.const %d)) (i64.const 2)) (i64.const 2))))) (i32.const 1))) (if (i32.ge_s (local.get $lbl) (i32.const 0)) (then (br $L))))) %s (call $dispatch (local.get $t)) (return)' % (R(rn[0]), F.addr, F.end - F.addr, TBASE, L)
        return '(local.set $t %s) %s (call $dispatch (local.get $t)) (return)' % (R(rn[0]), L)
    if m == 'ret': return ('@SYNCRET@' if os.environ.get('ABI') == '2' else L) + ' (return)'
    if m == 'svc': return '(call $exit (i64.const %d)) (unreachable)' % i.address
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
fbodies = []; INDMAP = []; LEADMAP = {}
for a in sorted(funcs):
    n, sz = funcs[a]
    fbodies.append(tr_func(a, n, sz))
def KMOD():
    W8 = lambda i: struct.unpack_from('<Q', d, TOFF + i - TBASE)[0] if i - TBASE + 8 <= TSIZE else 0
    ld = ''.join('(global.set $gx%d (i64.load offset=%d (local.get $xp)))' % (k, 8 * k) for k in range(31)) + '(global.set $gsp (i64.load offset=248 (local.get $xp)))(global.set $tpidr (i64.load offset=280 (local.get $xp)))(global.set $gnzcv (i32.shr_u (i32.load offset=264 (local.get $xp)) (i32.const 28)))' + \
        ''.join('(global.set $gvl%d (i64.load offset=%d (local.get $xp)))(global.set $gvh%d (i64.load offset=%d (local.get $xp)))' % (k, 288 + 16 * k, k, 296 + 16 * k) for k in range(32))
    st = ''.join('(i64.store offset=%d (local.get $xp) (global.get $gx%d))' % (8 * k, k) for k in range(31)) + '(i64.store offset=248 (local.get $xp) (global.get $gsp))(i64.store offset=280 (local.get $xp) (global.get $tpidr))(i32.store offset=264 (local.get $xp) (i32.shl (global.get $gnzcv) (i32.const 28)))(i64.store offset=256 (local.get $xp) (global.get $epc))' + \
        ''.join('(i64.store offset=%d (local.get $xp) (global.get $gvl%d))(i64.store offset=%d (local.get $xp) (global.get $gvh%d))' % (288 + 16 * k, k, 296 + 16 * k, k) for k in range(32))
    # identity check: the 8 bytes at the entry (through kwemu's exec TLB, 2 ways at tlb_x_off 34568, 32-byte entries) must equal this ELF's
    import struct as _st
    pm = bytearray(IND); fidx = {a: k + 1 for k, a in enumerate(fl)}
    for a_, (fa, k_) in LEADMAP.items(): _st.pack_into('<I', pm, a_ - TBASE, fidx[fa] | (k_ << 16))
    esc = lambda b: ''.join('\\%02x' % c for c in b)
    datas = '(data (memory $pm) (i32.const 0) "%s") (data (memory $pm) (i32.const %d) "%s")' % (esc(pm), 2 * IND, esc(d[TOFF:TOFF + TSIZE]))
    chk = ''.join('(i64.store @PM@ (i32.const %d) (i64.const %d))' % (2 * IND + 8 * k, W8(a) - (1 << 64) if W8(a) >= (1 << 63) else W8(a)) for k, a in enumerate(fl))
    return """(module
 (import "env" "memory" (memory $km 0))
 (memory $pm (export "pm") %d)
 (global (export "tbase") i64 (i64.const @TB@)) (global (export "hist") i32 (i32.const @HIST@))
 (tag $exit)
 (global $epc (mut i64) (i64.const 0)) (global $gcpu (mut i64) (i64.const 0)) (global $girqp (mut i64) (i64.const 0))
 (global $synced (mut i32) (i32.const 0)) (global $steps (mut i32) (i32.const 0)) (global $gnzcv (mut i32) (i32.const 0))
 (global $nent (export "nent") (mut i32) (i32.const 0)) (global $nexit (export "nexit") (mut i32) (i32.const 0)) (global $nmiss (export "nmiss") (mut i32) (i32.const 0)) (global $nnot (export "nnot") (mut i32) (i32.const 0))
 (global $lastexit (export "lastexit") (mut i64) (i64.const 0))
 (global $nhb (export "nhb") (mut i32) (i32.const 0)) (global $nwalk (export "nwalk") (mut i32) (i32.const 0))
 (global $lastx (export "lastx") (mut i64) (i64.const 0)) (global $nflt (export "nflt") (mut i32) (i32.const 0))
 %s
 (table %d funcref) (elem (i32.const 1) %s)
 (type $vv (func)) (type $vi (func (param i32)))
 %s
 %s
 (func $exit (param $pc i64) (global.set $epc (local.get $pc)) (throw $exit))
 (func $exitf (param $pc i64) (global.set $nflt (i32.add (global.get $nflt) (i32.const 1))) (global.set $epc (local.get $pc)) (throw $exit))
 (func $lookup (param $pc i64) (result i32)
   (if (i64.ge_u (i64.sub (local.get $pc) (i64.const %d)) (i64.const %d)) (then (return (i32.const 0))))
   (i32.load @PM@ (i32.wrap_i64 (i64.and (i64.sub (local.get $pc) (i64.const %d)) (i64.const -4)))))
 (func $dispatch (param $pc i64) (local $i i32)
   (local.set $i (call $lookup (local.get $pc)))
   (if (i32.eqz (local.get $i)) (then (call $exit (local.get $pc)) (unreachable)))
   (call_indirect (type $vi) (i32.shr_u (local.get $i) (i32.const 16)) (i32.and (local.get $i) (i32.const 0xffff))))
 (func $init @INDMAP@)
 %s
 (start $init)
 (func (export "entry") (param $pc i64) (result i32) (if (i64.ge_u (i64.sub (local.get $pc) (i64.const %d)) (i64.const %d)) (then (return (i32.const -1)))) (call $lookup (local.get $pc)))
 ;; kwemu JIT slot ABI: f(x = &kw_regs.x, cpu, irqp, jl) -> (jl << 8) | code; 0 = handed back at op 0, 64 = done (pc in x[32])
 (func (export "f") (param $x i64) (param $cpu i64) (param $irqp i64) (param $jl i64) (result i64) (local $xp i32) (local $i i32) (local $pc i64) (local $e i32) (local $h i32) (local $s0 i32)
  (if (i64.eqz (local.get $cpu)) (then (return (i64.const 0))))
  (local.set $xp (i32.wrap_i64 (local.get $x))) (global.set $lastx (local.get $x))
  (local.set $pc (i64.load offset=256 (local.get $xp)))
  (local.set $i (call $lookup (local.get $pc)))
  (if (i32.eqz (local.get $i)) (then (global.set $nnot (i32.add (global.get $nnot) (i32.const 1))) (return (i64.shl (local.get $jl) (i64.const 8)))))
  (local.set $e (i32.wrap_i64 (i64.add (local.get $cpu) (i64.add (i64.const 34568) (i64.mul (i64.rem_u (i64.shr_u (local.get $pc) (i64.const 12)) (i64.const 256)) (i64.const 64))))))
  (if (i64.ne (i64.load (local.get $e)) (i64.shr_u (local.get $pc) (i64.const 12))) (then (local.set $e (i32.add (local.get $e) (i32.const 32)))))
  (if (i32.or (i64.ne (i64.load (local.get $e)) (i64.shr_u (local.get $pc) (i64.const 12))) (i64.gt_u (i64.and (local.get $pc) (i64.const 4095)) (i64.const 4088)))
    (then (global.set $nmiss (i32.add (global.get $nmiss) (i32.const 1))) (return (i64.shl (local.get $jl) (i64.const 8)))))
  (local.set $h (i32.wrap_i64 (i64.add (i64.load offset=8 (local.get $e)) (local.get $pc))))
  (if (i64.ne (i64.load (local.get $h)) (i64.load @PM@ (i32.add (i32.const %d) (i32.wrap_i64 (i64.sub (local.get $pc) (i64.const %d))))))
    (then (global.set $nmiss (i32.add (global.get $nmiss) (i32.const 1))) (return (i64.shl (local.get $jl) (i64.const 8)))))
  (global.set $nent (i32.add (global.get $nent) (i32.const 1)))
  (global.set $gcpu (local.get $cpu)) (global.set $girqp (local.get $irqp)) (global.set $synced (i32.const 0))
  %s
  (local.set $s0 (global.get $steps))
  (try $T (do (call_indirect (type $vi) (i32.shr_u (local.get $i) (i32.const 16)) (i32.and (local.get $i) (i32.const 0xffff))) (global.set $epc (global.get $gx30)))
    (catch $exit (global.set $nexit (i32.add (global.get $nexit) (i32.const 1))) (global.set $lastexit (global.get $epc))
      (if (i64.lt_u (i64.sub (global.get $epc) (i64.const @TB@)) (i64.const @TS@)) (then (local.set $e (i32.add (i32.const @HIST@) (i32.wrap_i64 (i64.and (i64.sub (global.get $epc) (i64.const @TB@)) (i64.const -4))))) (i32.store @PM@ (local.get $e) (i32.add (i32.load @PM@ (local.get $e)) (i32.const 1)))))))
  (if (i32.and (i64.eq (global.get $epc) (local.get $pc)) (i32.eq (global.get $steps) (i32.add (local.get $s0) (i32.const 1))))
    (then (global.set $nhb (i32.add (global.get $nhb) (i32.const 1))) (return (i64.shl (local.get $jl) (i64.const 8)))))
  %s
  (i64.or (i64.shl (local.get $jl) (i64.const 8)) (i64.const 64)))
%s)
""" % (PAGES, GLOB + '(global $gnzcv_unused (mut i32) (i32.const 0))', len(fl) + 1, tbl, EA, RT, TBASE, TSIZE, TBASE, datas, TBASE, TSIZE, 2 * IND, TBASE, ld, st, txt)
txt = '\n'.join(fbodies).replace('(nop_i64 (local.get $fr))', '(local.get $fr)')
fl = sorted(funcs)
tbl = ' '.join('$f%x' % a for a in fl)
# function-entry map: guest pc -> table index (+1), dense over text
pcmap2 = None
PCB = 0x100000 if MODEL != 'K' else 0
pcmap = ''.join('(i32.store @PM@ (i32.const %d) (i32.const %d))' % (PCB + ((a - TBASE) >> 2) * 4, k + 1) for k, a in enumerate(fl))
GLOB = ''.join('(global $gx%d (export "x%d") (mut i64) (i64.const 0))' % (k, k) for k in range(31)) + '(global $gsp (export "sp") (mut i64) (i64.const 0))' + \
    ''.join('(global $gvl%d (mut i64) (i64.const 0))(global $gvh%d (mut i64) (i64.const 0))' % (k, k) for k in range(32)) + '(global $tpidr (export "tpidr") (mut i64) (i64.const 0))'
if MODEL == 'D':
    pass
if MODEL == 'K':
    IND = (TSIZE + 0xffff) & ~0xffff; PAGES = 4 * IND // 65536 + 2
    # kwemu's data TLB (Cpu.priv.tlb_r / tlb_w at 1800 / 18184, measured from the JIT's emitted tlbCheck); a miss walks
    # the Sv48 tables like kwemu's Cpu.translate and fills the entry, or exits (fault, straddle, store to an X page:
    # kwemu decides the code flag there)
    EA = '''(func $walk (param $a i64) (param $pc i64) (param $w i32) (result i64) (local $t i64) (local $e i64) (local $lv i64) (local $need i64) (local $add i64) (local $slot i32)
  (if (i64.ne (i64.shr_u (local.get $a) (i64.const 48)) (i64.const 0)) (then (call $exitf (local.get $pc)) (unreachable)))
  (local.set $t (i64.load offset=8 (i32.wrap_i64 (global.get $gcpu)))) (local.set $lv (i64.const 3))
  (block $leaf (loop $l
    (local.set $e (i64.load (i32.wrap_i64 (i64.add (i64.add (i64.load (i32.wrap_i64 (global.get $gcpu))) (local.get $t))
      (i64.shl (i64.and (i64.shr_u (local.get $a) (i64.add (i64.const 12) (i64.mul (i64.const 9) (local.get $lv)))) (i64.const 511)) (i64.const 3))))))
    (if (i64.eqz (i64.and (local.get $e) (i64.const 1))) (then (call $exitf (local.get $pc)) (unreachable)))
    (if (i64.ne (i64.and (local.get $e) (i64.const 14)) (i64.const 0)) (then
      (if (i64.ne (local.get $lv) (i64.const 0)) (then (call $exitf (local.get $pc)) (unreachable))) (br $leaf)))
    (if (i64.eqz (local.get $lv)) (then (call $exitf (local.get $pc)) (unreachable)))
    (local.set $t (i64.shl (i64.and (i64.shr_u (local.get $e) (i64.const 10)) (i64.const 0xfffffffffff)) (i64.const 12)))
    (local.set $lv (i64.sub (local.get $lv) (i64.const 1))) (br $l)))
  (local.set $need (select (i64.const 0xd4) (i64.const 0x52) (local.get $w)))
  (if (i64.ne (i64.and (local.get $e) (local.get $need)) (local.get $need)) (then (call $exitf (local.get $pc)) (unreachable)))
  (if (i64.eq (i64.and (local.get $e) (i64.const 6)) (i64.const 4)) (then (call $exitf (local.get $pc)) (unreachable)))
  (if (i32.and (local.get $w) (i64.ne (i64.and (local.get $e) (i64.const 8)) (i64.const 0))) (then (call $exitf (local.get $pc)) (unreachable)))
  (local.set $add (i64.sub (i64.add (i64.load (i32.wrap_i64 (global.get $gcpu))) (i64.shl (i64.and (i64.shr_u (local.get $e) (i64.const 10)) (i64.const 0xfffffffffff)) (i64.const 12)))
    (i64.shl (i64.shr_u (local.get $a) (i64.const 12)) (i64.const 12))))
  (local.set $slot (i32.add (select (i32.const 18184) (i32.const 1800) (local.get $w)) (i32.wrap_i64 (i64.add (global.get $gcpu) (i64.and (i64.shr_u (local.get $a) (i64.const 8)) (i64.const 16368))))))
  (i64.store (local.get $slot) (i64.shr_u (local.get $a) (i64.const 12))) (i64.store offset=8 (local.get $slot) (local.get $add))
  (global.set $nwalk (i32.add (global.get $nwalk) (i32.const 1)))
  (local.get $add))
'''
    EA += '''(global $gflt (mut i32) (i32.const 0))
'''
    EA += '''(global $nstr (export "nstr") (mut i32) (i32.const 0))
(func $eas (param $a i64) (param $pc i64) (param $sz i32) (param $w i32) (result i32)
  (if (i64.gt_u (i64.add (i64.and (local.get $a) (i64.const 4095)) (i64.extend_i32_u (local.get $sz))) (i64.const 4096)) (then (global.set $nstr (i32.add (global.get $nstr) (i32.const 1))) (call $exit (local.get $pc)) (unreachable)))
  (i32.wrap_i64 (i64.add (call $walk (local.get $a) (local.get $pc) (local.get $w)) (local.get $a))))
'''
    for nm, off, w in (('r', 1800, 0), ('w', 18184, 1)):
        EA += '''(func $eax%s (param $a i64) (param $pc i64) (param $sz i32) (result i32) (local $e i32)
  (local.set $e (i32.wrap_i64 (i64.add (global.get $gcpu) (i64.and (i64.shr_u (local.get $a) (i64.const 8)) (i64.const 16368)))))
  (if (i64.eq (i64.load offset=%d (local.get $e)) (i64.shr_u (i64.add (local.get $a) (i64.extend_i32_u (i32.sub (local.get $sz) (i32.const 1)))) (i64.const 12))) (then (return (i32.wrap_i64 (i64.add (i64.load offset=%d (local.get $e)) (local.get $a))))))
  (call $eas (local.get $a) (local.get $pc) (local.get $sz) (i32.const %d)))
''' % (nm, off, off + 8, w)

        EA += '''(func $ea%s (param $a i64) (param $pc i64) (result i32) (local $e i32)
  (if (i64.gt_u (i64.and (local.get $a) (i64.const 4095)) (i64.const 4064)) (then (call $exit (local.get $pc)) (unreachable)))
  (local.set $e (i32.wrap_i64 (i64.add (global.get $gcpu) (i64.and (i64.shr_u (local.get $a) (i64.const 8)) (i64.const 16368)))))
  (if (i64.eq (i64.load offset=%d (local.get $e)) (i64.shr_u (local.get $a) (i64.const 12))) (then (return (i32.wrap_i64 (i64.add (i64.load offset=%d (local.get $e)) (local.get $a))))))
  (i32.wrap_i64 (i64.add (call $walk (local.get $a) (local.get $pc) (i32.const %d)) (local.get $a))))
''' % (nm, off, off + 8, w)
if MODEL == 'C': MODEL_EA = 'B'
else: MODEL_EA = MODEL
if MODEL_EA == 'D':
    EA = '(global $base (mut i32) (i32.const 0)) (func $ea (param $a i64) (result i32) (i32.add (global.get $base) (i32.and (i32.wrap_i64 (local.get $a)) (i32.const 0x1fffffff))))'
elif MODEL_EA == 'A':
    EA = '(func $ea (param $a i64) (result i32) (i32.wrap_i64 (local.get $a)))'
elif MODEL_EA != 'K':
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
if MODEL == 'K' and os.environ.get('NOTRY'):
    EA = EA.replace('(call $exitf (local.get $pc)) (unreachable)', '(global.set $nflt (i32.add (global.get $nflt) (i32.const 1))) (global.set $gflt (i32.const 1)) (return (i64.const 0))')
    EA = EA.replace('(call $exit (local.get $pc)) (unreachable)', '(global.set $gflt (i32.const 1)) (return (i32.const 0))')
RT = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'rt.wat')).read()
if MODEL == 'K': mod = KMOD()
else: mod = '''(module
 (import "env" "mem" (memory 8192))
 (import "env" "svc" (func $svc))
 (import "env" "untr" (func $untr (param i64)))
 (import "env" "fault" (func $fault (param i64)))
 (import "env" "preempt" (func $preempt))
 (global $fuel (export "fuel") (mut i32) (i32.const 1000000))
 %s
 (table %d funcref) (elem (i32.const 1) %s)
 (type $vv (func))
 %s
 %s
 (func $dispatch (param $pc i64) (local $i i32)
   (if (i64.ge_u (i64.sub (local.get $pc) (i64.const %d)) (i64.const %d)) (then (call $exit (local.get $pc)) (unreachable)))
   (local.set $i (i32.load (i32.add (i32.const 0x100000) (i32.wrap_i64 (i64.shl (i64.shr_u (i64.sub (local.get $pc) (i64.const %d)) (i64.const 2)) (i64.const 2))))))
   (if (i32.eqz (local.get $i)) (then (call $exit (local.get $pc)) (unreachable)))
   (call_indirect (type $vv) (local.get $i)))
 (func (export "init") %s @INDMAP@)
 (func (export "run") (call $dispatch (i64.const %d)))
%s)
''' % (GLOB, len(fl) + 1, tbl, EA, RT, TBASE, TSIZE, TBASE, pcmap, entry, txt)
mod = mod.replace('@INDMAP@', ''.join('(i32.store @PM@ (i32.const %d) (i32.const %d))' % ((IND if MODEL == 'K' else 0x800000) + ((a - TBASE) >> 2) * 4, k + 1) for a, k in INDMAP))
if MODEL == 'K': mod = mod.replace('@TB@', str(TBASE)).replace('@TS@', str(TSIZE)).replace('@HIST@', str(3 * IND + 65536))
mod = mod.replace('@PM@', '$pm' if MODEL == 'K' else '').replace('@IND@', str(IND) if MODEL == 'K' else str(0x800000))
open(OUT, 'w').write(mod)
json.dump({'func_sources': src, 'first_func': min(funcs) - TBASE, 'funcs': len(funcs), 'untranslated': untrans, 'stats': stats, 'text_bytes': TSIZE}, open(OUT + '.json', 'w'), indent=1)
print(json.dumps({'funcs': len(funcs), 'untranslated': sum(untrans.values()), 'ops': untrans.most_common(), 'stats': stats}))
