# derive aot_k.py (model K: run inside the unkernel VM on kwemu's kw_regs + data TLB) from the spike's aot.py
s = open('aot.py').read()
def rep(old, new, count=1):
    global s
    n = s.count(old)
    assert n == count, (n, old[:80])
    s = s.replace(old, new)
rep("ELF, OUT, MODEL = sys.argv[1], sys.argv[2], sys.argv[3]", "ELF, OUT, MODEL = sys.argv[1], sys.argv[2], sys.argv[3]\nCUR = [None]\nSTW = ('st', 'swp', 'cas', 'ldadd', 'ldclr', 'ldset', 'ldeor', 'ldsmax', 'ldsmin', 'ldumax', 'ldumin')")
rep("        if MODEL != 'C': return '(call $ea %s)' % a",
    "        if MODEL == 'K': return '(call $ea%s %s (i64.const %d))' % ('w' if CUR[0].mnemonic.startswith(STW) else 'r', a, CUR[0].address)\n        if MODEL != 'C': return '(call $ea %s)' % a")
rep("    for i in body_insns:\n        a = i.address\n", "    for i in body_insns:\n        CUR[0] = i\n        a = i.address\n")
rep("(call $untr ", "(call $exit ", 4)
rep("    if m == 'svc': return L + ' (call $svc) ' + RL", "    if m == 'svc': return '(call $exit (i64.const %d)) (unreachable)' % i.address")
# preemption: back-edges check *irq_pending (kwemu's irqp) and exit at the loop head
rep("            return fuel + '(local.set $lbl", "            if MODEL == 'K' and not os.environ.get('NOIRQ'): fuel = '(global.set $steps (i32.add (global.get $steps) (i32.const 1))) (if (i32.load (i32.wrap_i64 (global.get $girqp))) (then (call $exit (i64.const %d)) (unreachable))) ' % t\n            return fuel + '(local.set $lbl")
# flags: start as the explicit NZCV from kw_regs; on exit, the innermost frame writes back its registers + materialized NZCV
rep("    bodytxt = ''.join(out)", "    if MODEL == 'K': sync_in += '(local.set $fk (i32.const 6))(local.set $fr (i64.extend_i32_u (global.get $gnzcv)))'\n    bodytxt = ''.join(out)")
rep("    txt = head + '  (loop $L ' + opens + disp + ') ;; E0\\n' + bodytxt + '\\n  ' + sync_out + ' (return)))\\n'",
    "    if MODEL == 'K':\n        txt = head + '  (try $T (do (loop $L ' + opens + disp + ') ;; E0\\n' + bodytxt + '\\n  ' + sync_out + ' (return))) (catch $exit (if (i32.eqz (global.get $synced)) (then ' + sync_out + ' (global.set $gnzcv (call $nzcv (local.get $fk) (local.get $fa) (local.get $fb) (local.get $fr))) (global.set $synced (i32.const 1)))) (rethrow $T))))\\n'\n    else: txt = head + '  (loop $L ' + opens + disp + ') ;; E0\\n' + bodytxt + '\\n  ' + sync_out + ' (return)))\\n'")
# private memory for the pc maps (memory 1); guest memory is the kernel's (memory 0)
rep("(i32.load (i32.add (i32.const 0x800000)", "(i32.load @PM@ (i32.add (i32.const @IND@)")
rep("pcmap = ''.join('(i32.store (i32.const %d) (i32.const %d))' % (0x100000 + ", "PCB = 0x100000 if MODEL != 'K' else 0\npcmap = ''.join('(i32.store @PM@ (i32.const %d) (i32.const %d))' % (PCB + ")
rep("if MODEL == 'C': MODEL_EA = 'B'", """if MODEL == 'K':
    IND = (TSIZE + 0xffff) & ~0xffff; PAGES = 4 * IND // 65536 + 2
    # kwemu's data TLB (Cpu.priv.tlb_r / tlb_w at 1800 / 18184, measured from the JIT's emitted tlbCheck); a miss walks
    # the Sv48 tables like kwemu's Cpu.translate and fills the entry, or exits (fault, straddle, store to an X page:
    # kwemu decides the code flag there)
    EA = '''(func $walk (param $a i64) (param $pc i64) (param $w i32) (result i64) (local $t i64) (local $e i64) (local $lv i64) (local $need i64) (local $add i64) (local $slot i32)
  (if (i64.ne (i64.shr_u (local.get $a) (i64.const 48)) (i64.const 0)) (then (call $exit (local.get $pc)) (unreachable)))
  (local.set $t (i64.load offset=8 (i32.wrap_i64 (global.get $gcpu)))) (local.set $lv (i64.const 3))
  (block $leaf (loop $l
    (local.set $e (i64.load (i32.wrap_i64 (i64.add (i64.add (i64.load (i32.wrap_i64 (global.get $gcpu))) (local.get $t))
      (i64.shl (i64.and (i64.shr_u (local.get $a) (i64.add (i64.const 12) (i64.mul (i64.const 9) (local.get $lv)))) (i64.const 511)) (i64.const 3))))))
    (if (i64.eqz (i64.and (local.get $e) (i64.const 1))) (then (call $exit (local.get $pc)) (unreachable)))
    (if (i64.ne (i64.and (local.get $e) (i64.const 14)) (i64.const 0)) (then
      (if (i64.ne (local.get $lv) (i64.const 0)) (then (call $exit (local.get $pc)) (unreachable))) (br $leaf)))
    (if (i64.eqz (local.get $lv)) (then (call $exit (local.get $pc)) (unreachable)))
    (local.set $t (i64.shl (i64.and (i64.shr_u (local.get $e) (i64.const 10)) (i64.const 0xfffffffffff)) (i64.const 12)))
    (local.set $lv (i64.sub (local.get $lv) (i64.const 1))) (br $l)))
  (local.set $need (select (i64.const 0xd4) (i64.const 0x52) (local.get $w)))
  (if (i64.ne (i64.and (local.get $e) (local.get $need)) (local.get $need)) (then (call $exit (local.get $pc)) (unreachable)))
  (if (i64.eq (i64.and (local.get $e) (i64.const 6)) (i64.const 4)) (then (call $exit (local.get $pc)) (unreachable)))
  (if (i32.and (local.get $w) (i64.ne (i64.and (local.get $e) (i64.const 8)) (i64.const 0))) (then (call $exit (local.get $pc)) (unreachable)))
  (local.set $add (i64.sub (i64.add (i64.load (i32.wrap_i64 (global.get $gcpu))) (i64.shl (i64.and (i64.shr_u (local.get $e) (i64.const 10)) (i64.const 0xfffffffffff)) (i64.const 12)))
    (i64.shl (i64.shr_u (local.get $a) (i64.const 12)) (i64.const 12))))
  (local.set $slot (i32.add (select (i32.const 18184) (i32.const 1800) (local.get $w)) (i32.wrap_i64 (i64.add (global.get $gcpu) (i64.and (i64.shr_u (local.get $a) (i64.const 8)) (i64.const 16368))))))
  (i64.store (local.get $slot) (i64.shr_u (local.get $a) (i64.const 12))) (i64.store offset=8 (local.get $slot) (local.get $add))
  (global.set $nwalk (i32.add (global.get $nwalk) (i32.const 1)))
  (local.get $add))
'''
    for nm, off, w in (('r', 1800, 0), ('w', 18184, 1)):
        EA += '''(func $ea%s (param $a i64) (param $pc i64) (result i32) (local $e i32)
  (if (i64.gt_u (i64.and (local.get $a) (i64.const 4095)) (i64.const 4064)) (then (call $exit (local.get $pc)) (unreachable)))
  (local.set $e (i32.wrap_i64 (i64.add (global.get $gcpu) (i64.and (i64.shr_u (local.get $a) (i64.const 8)) (i64.const 16368)))))
  (if (i64.eq (i64.load offset=%d (local.get $e)) (i64.shr_u (local.get $a) (i64.const 12))) (then (return (i32.wrap_i64 (i64.add (i64.load offset=%d (local.get $e)) (local.get $a))))))
  (i32.wrap_i64 (i64.add (call $walk (local.get $a) (local.get $pc) (i32.const %d)) (local.get $a))))\n''' % (nm, off, off + 8, w)
if MODEL == 'C': MODEL_EA = 'B'""")
rep("else:\n    # direct-mapped 4096-entry", "elif MODEL_EA != 'K':\n    # direct-mapped 4096-entry")
rep("mod = '''(module", "if MODEL == 'K': mod = KMOD()\nelse: mod = '''(module")
rep("mod = mod.replace('@INDMAP@', ''.join('(i32.store (i32.const %d) (i32.const %d))' % (0x800000 + ",
    "mod = mod.replace('@INDMAP@', ''.join('(i32.store @PM@ (i32.const %d) (i32.const %d))' % ((IND if MODEL == 'K' else 0x800000) + ")
rep("open(OUT, 'w').write(mod)", "if MODEL == 'K': mod = mod.replace('@TB@', str(TBASE)).replace('@TS@', str(TSIZE)).replace('@HIST@', str(3 * IND + 65536))\nmod = mod.replace('@PM@', '$pm' if MODEL == 'K' else '').replace('@IND@', str(IND) if MODEL == 'K' else str(0x800000))\nopen(OUT, 'w').write(mod)")

# --- leaders as entries: any aot block leader can be entered (param $entry = label), bl/blr+4 are leaders ---
rep("        if m in ('ret', 'br', 'svc'): lead.add(i.address + 4)", "        if m in ('ret', 'br', 'svc') or (MODEL == 'K' and m in ('bl', 'blr')): lead.add(i.address + 4)")
rep("    bidx = {a: k for k, a in enumerate(lead)}\n", "    bidx = {a: k for k, a in enumerate(lead)}\n    for a_, k_ in bidx.items(): LEADMAP[a_] = (addr, k_)\n")
rep("fbodies = []; INDMAP = []", "fbodies = []; INDMAP = []; LEADMAP = {}")
rep("    head = '(func $f%x", "    if MODEL == 'K': locs = '(param $entry i32)' + locs\n    head = '(func $f%x")
rep("    txt = head + '  (try $T", "    head += '(local.set $lbl (local.get $entry)) (global.set $steps (i32.add (global.get $steps) (i32.const 1)))'\n        txt = head + '  (try $T")
rep("        if t in funcs: return '@SYNCOUT@ (call $f%x) (return)' % t", "        if t in funcs: return '@SYNCOUT@ (call $f%x%s) (return)' % (t, ' (i32.const 0)' if MODEL == 'K' else '')")
rep("        if t in funcs: return '(call $f%x)' % t", "        if t in funcs: return '(call $f%x%s)' % (t, ' (i32.const 0)' if MODEL == 'K' else '')")
# KMOD: the module text for model K
rep("txt = '\\n'.join(fbodies)", r'''def KMOD():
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
 (global $lastx (export "lastx") (mut i64) (i64.const 0))
 %s
 (table %d funcref) (elem (i32.const 1) %s)
 (type $vv (func)) (type $vi (func (param i32)))
 %s
 %s
 (func $exit (param $pc i64) (global.set $epc (local.get $pc)) (throw $exit))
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
txt = '\n'.join(fbodies)''')
s = s.replace("open(__file__.replace('aot.py', 'rt.wat'))", "open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'rt.wat'))")
open('aot_k.py', 'w').write(s)
print('ok')
