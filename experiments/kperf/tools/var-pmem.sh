# pricing build: every data load/store fast path does its TLB entry check twice (a second, volatile read of the
# entry's tag and add, folded into a volatile sink): time(pmem) - time(base) ~ the softMMU fast path.
python3 - <<'PY'
p='src/emu/kwemu.zig'; s=open(p).read()
s=s.replace('''pub const stats_on = @import("kwemu_options").stats;''','''pub const stats_on = @import("kwemu_options").stats;
var kperf_sink: u64 = 0;
inline fn kperfPrice(e: *const Tlb, va: u64, comptime T: type) void {
    const v: *const volatile Tlb = @ptrCast(e);
    const hit = v.tag == (va +% (@sizeOf(T) - 1)) >> page_shift;
    @as(*volatile u64, &kperf_sink).* = if (hit) va +% v.add else 0;
}''',1)
old='''        const e = &self.priv.tlb_r[@intCast((va >> page_shift) & (dtlb_n - 1))];
        if (e.tag == (va +% (@sizeOf(T) - 1)) >> page_shift) return hostLoad(T, va +% e.add);'''
assert s.count(old)==1
s=s.replace(old,'''        const e = &self.priv.tlb_r[@intCast((va >> page_shift) & (dtlb_n - 1))];
        kperfPrice(e, va, T);
        if (e.tag == (va +% (@sizeOf(T) - 1)) >> page_shift) return hostLoad(T, va +% e.add);''')
old='''        const e = &self.priv.tlb_w[@intCast((va >> page_shift) & (dtlb_n - 1))];
        if (e.tag == (va +% (@sizeOf(T) - 1)) >> page_shift) {
            hostStore(T, va +% e.add, v);'''
assert s.count(old)==1
s=s.replace(old,'''        const e = &self.priv.tlb_w[@intCast((va >> page_shift) & (dtlb_n - 1))];
        kperfPrice(e, va, T);
        if (e.tag == (va +% (@sizeOf(T) - 1)) >> page_shift) {
            hostStore(T, va +% e.add, v);''')
open(p,'w').write(s)
PY
