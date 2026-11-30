# pricing build: NZCV of every flag-setting add/sub is computed a second time from volatile copies of its inputs
# into a volatile sink: time(pflag) - time(base) ~ eager flag computation of adds/subs (logic flags not priced).
python3 - <<'PY'
p='src/a64/opexec.zig'; s=open(p).read()
old='''inline fn addFlags(a: u64, b: u64, cin: u64) struct { r: u64, f: u32 } {
    const s1 = a +% b;'''
assert s.count(old)==1
s=s.replace(old,'''var kperf_in: [3]u64 = .{ 0, 0, 0 };
var kperf_out: u32 = 0;
inline fn addFlags(a: u64, b: u64, cin: u64) struct { r: u64, f: u32 } {
    {
        const vi: *volatile [3]u64 = &kperf_in;
        vi[0] = a;
        vi[1] = b;
        vi[2] = cin;
        const a2 = vi[0];
        const b2 = vi[1];
        const t1 = a2 +% b2;
        const t = t1 +% vi[2];
        const c2: u64 = @intFromBool(t1 < a2) | @intFromBool(t < t1);
        @as(*volatile u32, &kperf_out).* = @truncate(((t >> 63) << 31) | (@as(u64, @intFromBool(t == 0)) << 30) | (c2 << 29) | ((((a2 ^ t) & (b2 ^ t)) >> 63) << 28));
    }
    const s1 = a +% b;''')
open(p,'w').write(s)
PY
