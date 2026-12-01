# pricing build: every block decode is done twice (the second over the first, same slots): time(dec2x) - time(base) = decode time
python3 - <<'PY'
p='src/emu/kwemu.zig'; s=open(p).read()
old='        D.decode(self, b, pc, host);\n        b.tgen = gen;'
assert s.count(old)==1
s=s.replace(old,'        const kperf_save = self.priv.ops_used;\n        D.decode(self, b, pc, host);\n        self.priv.ops_used = kperf_save;\n        D.decode(self, b, pc, host);\n        b.tgen = gen;')
open(p,'w').write(s)
PY
