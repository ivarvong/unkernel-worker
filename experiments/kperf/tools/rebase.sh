#!/bin/bash
# rebase.sh: a fresh copy of the shared tree (S/kperf-rebase, node_modules symlinked) with kperf's changes applied.
set -euo pipefail
S=$S
K=$S/kperf B=$S/kperf-rebase SH=~/code/unkernel-worker
rm -rf $B; mkdir -p $B
rsync -a --exclude node_modules --exclude .cloudflare --exclude .env --exclude .wrangler --exclude .dev.vars --exclude .git --exclude vendor --exclude zig-out --exclude .zig-cache $SH/ $B/
ln -sfn $SH/cf-worker/node_modules $B/cf-worker/node_modules; ln -sfn ../node_modules $B/cf-worker/dev-local/node_modules
cd $B
for f in js/core/block.ts cf-worker/src/store.ts cf-worker/src/index.ts; do patch -s -p0 $f < $K/tools-kperf/mine-$(basename $f).diff; done
for f in src/emu/kwemu.zig src/a64/tier.zig src/a64/run.zig src/a64/tier_tests.zig; do cmp -s $SH/$f $B/$f || true; diff -u $SH/$f $K/$f > /tmp/kperf-$$.diff || true; patch -s -p0 $f < /tmp/kperf-$$.diff; done; rm -f /tmp/kperf-$$.diff
cp $K/js/core/kperf.ts js/core/; cp $K/cf-worker/src/kperf-stats.ts cf-worker/src/
python3 - <<'PY'
def rep(path, old, new, count=1):
    s=open(path).read(); assert s.count(old)==count, (path, old[:70], s.count(old)); open(path,'w').write(s.replace(old,new))
k='js/core/kernel.ts'
rep(k,'import { errorText } from "./output.ts";','import { errorText } from "./output.ts";\nimport { countImports, kperf } from "./kperf.ts";')
rep(k,'''			wasi_snapshot_preview1: this.wasi.imports(),
		};
''','''			wasi_snapshot_preview1: this.wasi.imports(),
		};
		if (kperf.on) { countImports(unkernel); countImports(imports.wasi_snapshot_preview1!); }
''')
rep(k,'''				k.stats.switches++;''','''				k.stats.switches++;
				if (kperf.on) kperf.c.switches++;''')
rep(k,'''=> k.snapshotPoint(result, blocker, freeMap, freeBits)),''','''=> { if (kperf.on) kperf.c.snapshotPoints++; return k.snapshotPoint(result, blocker, freeMap, freeBits); }),''')
w='js/core/wasi.ts'
s=open(w).read(); i=s.index('\nimport '); s=s[:i]+'\nimport { bump, kperf, wakeKind } from "./kperf.ts";'+s[i:]; open(w,'w').write(s)
rep(w,'''					starve.note("pollReady");''','''					starve.note("pollReady");
					if (kperf.on) kperf.c.pollReady++;''')
rep(w,'''					starve.note("pollPoller");''','''					starve.note("pollPoller");
					if (kperf.on) kperf.c.pollPoller++;''')
rep(w,'''					let settled = false;
					const done = (byTimer?: unknown) => {
						if (settled) return;
						settled = true;''','''					let settled = false;
					const t0 = kperf.on ? performance.now() : 0;
					const done = (byTimer?: unknown) => {
						if (settled) return;
						settled = true;
						if (kperf.on) {
							let bits = 0;
							try { if (k.irqAddr !== undefined) bits = k.dv().getUint32(k.irqAddr, true); } catch { /* gone */ }
							const kind = wakeKind(byTimer === true, bits);
							bump(kperf.c.idle, kind);
							bump(kperf.c.idleMs, kind, performance.now() - t0);
						}''')
rep(w,'''				k.stats.yields++;''','''				k.stats.yields++;
				if (kperf.on) kperf.c.yields++;''')
# drop the local A/B alt kernel (needs a second bundle in src/)
x='cf-worker/src/index.ts'
rep(x,'''// LOCAL kperf A/B only: a second kernel bundle a /run/ can ask for (`alt: true`), so two kernels run side by side.
import altKernelModule from "./unkernel-alt.wasm";
''','')
rep(x,''' ...(alt ? { kernel: altKernelModule as WebAssembly.Module } : {}),''','')
rep(x,''', ...(job.alt === true && (env as { KPROF_LOCAL?: string }).KPROF_LOCAL === "1" ? { alt: true } : {})''','')
rep(x,'''; alt?: boolean };''',' };')
rep(x,'''; alt?: boolean } = {}''',' } = {}')
rep(x,''', opts.alt === true); r.rowsWritten''','); r.rowsWritten')
rep(x,''', alt = false): Promise''','): Promise')
PY
echo rebased; ls $B/cf-worker/src | head -30 >/dev/null
