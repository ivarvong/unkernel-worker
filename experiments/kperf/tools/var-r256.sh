# variant: without a JIT host the tenured ring is 256K ops (nursery 192K)
python3 - <<'PY'
p='src/emu/kwemu.zig'; s=open(p).read()
old='''    cpu.flushAll();
    cpu.resetCache();
    if (jc.enabled) jc.init(cpu);
}'''
assert s.count(old)==1
s=s.replace(old,'''    cpu.flushAll();
    cpu.resetCache();
    if (jc.enabled) jc.init(cpu);
    arenaSplit(cpu);
}

/// Without a JIT host the ring keeps blocks that came back after a reset (lookupSlow): give it more of the arena.
fn arenaSplit(cpu: *Cpu) void {
    const ring: u64 = if (jc.enabled and jc.table_ok) ten_default else nojit_ring;
    if (cpu.priv.ten_mask + 1 == ring) return;
    cpu.priv.nursery = nops - ring;
    cpu.priv.ten_mask = ring - 1;
    cpu.resetCache();
}
const nojit_ring: u64 = 256 * 1024;''')
old='''    if (jc.enabled) jc.forgetHost(cpu);
    cpu.resetCache();'''
assert s.count(old)==1
s=s.replace(old,'''    if (jc.enabled) jc.forgetHost(cpu);
    cpu.resetCache();
    arenaSplit(cpu);''')
open(p,'w').write(s)
PY
