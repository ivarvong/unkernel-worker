# LOG Fri Dec  4 04:23:15 UTC 2026
- 04:23:15 start; read wave-2 RESULT; w32h hits cold stubs on sys.exit(7) (libpython+0x1eafe0) and 'def (' (+0xf038c) -> re-profile negatives with wrec into hot2, retranslate
- 04:26:50 w32n (hot2 = hot + sys.exit/SyntaxError/raise profiles; libpython 5,733,410 B) local OK; src/aot/pyrun.js.txt (VFS port of run6) + mkvfs.mjs vfs.bin 6,864,455 B (715 entries, 9 files); node runpy.mjs: print(1)=1 rc0 189ms; exit7+stderr; SyntaxError rc1; cpu_nohash be753732231f 3.56s/2.64s (reuse)
- 04:28:47 R2 put aot/py32h/{4 wasm, vfs.bin} (unkernel-native-golden, shas in sha256.txt); src/aot-host.ts pyRun + POST /aot/py (index.ts); typecheck+lint ok; deploying
- 04:29:28 deployed v66871e44 (check rc=0 && cf deploy). prod print(1): cold wallMs 959 (http 1.41s) iso 01d6aad3 run1; warm 192 ms run2; out '1', rc 0. In-isolate Date.now frozen (dateMs 0) -> host wallMs is the measure
- 04:31:03 prod cpu_nohash x3: untranslated pc libpython+0x2286a0 (frozen in-isolate clock -> elapsed 0.0 -> unprofiled float-format path); reproduced locally with now=()=>0. hot3 = hot2 + frozen-clock profiles (+1 fn); libpython w32f 5,733,853 B sha 763c73b0; local frozen+real cpu_nohash be753732231f
- 04:31:33 R2 libpython replaced; loader id v2; check rc=0 && deploy v0800b419
- 04:32:16 PROD OK v0800b419 iso 751ceb02: print(1) cold wallMs 1426 (http 2.26s), warm 236/190/223; cpu_nohash be753732231f wallMs 11216 (1st, tier-up)/6362/6698, in-isolate dateMs 8530/3383/3782
- 04:32:47 reps=3 one req wallMs 19759 (6.59 s/run) all be753732231f; neg: exit7 code7+stderr, SyntaxError code1, ValueError traceback code1, 'import json' -> untranslated pc (code null, error) [cold stub, expected for profile build]; reps 9 -> 400
- 04:33:22 warm cpu n=3 (cpu-4..6) wallMs 6126/6621/5696 med 6126; 10 consecutive print(1) wallMs 97-154, all iso 751ceb02 runs 16..25 -> 25 runs in one Loader isolate, 0 resets
