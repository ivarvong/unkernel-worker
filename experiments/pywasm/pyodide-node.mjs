// node pyo.mjs MODE : pyodide timings. MODE=cold|snap. prints JSON lines
import { loadPyodide } from "pyodide"; import { readFileSync, writeFileSync, existsSync } from "node:fs";
const W = process.env.W, mode = process.argv[2], now = () => performance.now();
const out = (o) => console.log(JSON.stringify(o));
const run = (py, code) => { let s = ""; py.setStdout({ batched: (x) => { s += x + "\n"; } }); const t = now(); py.runPython(code); return { ms: Math.round(now() - t), out: s.trim().slice(0, 200) }; };
const IMP = "import json, re, decimal, datetime, asyncio, http.client, sqlite3, zlib";
if (mode === "mksnap") {
  const t = now(); const py = await loadPyodide({ _makeSnapshot: true }); const tl = now() - t;
  py.runPython(IMP); const snap = py.makeMemorySnapshot(); writeFileSync(W + "/tmp/pyo.snap", snap);
  out({ mode, loadMs: Math.round(tl), snapBytes: snap.length });
} else if (mode === "snap") {
  const t = now(); const py = await loadPyodide({ _loadSnapshot: readFileSync(W + "/tmp/pyo.snap") }); const tl = now() - t;
  out({ mode, loadMs: Math.round(tl), print1: run(py, "print(1)"), imp: run(py, IMP + "; print('ok')") });
} else {
  const t = now(); const py = await loadPyodide(); const tl = now() - t;
  const r = { mode, loadMs: Math.round(tl), print1: run(py, "print(1)"), imp: run(py, IMP + "; print('ok')") };
  if (process.env.BENCH) {
    r.cpu = run(py, readFileSync(W + "/py/cpu.py", "utf8")); r.cext = run(py, readFileSync(W + "/py/cext.py", "utf8"));
    const t2 = now(); await py.loadPackage("numpy"); r.npLoadMs = Math.round(now() - t2);
    r.np = run(py, readFileSync(W + "/py/np.py", "utf8"));
    r.memBytes = py._module.HEAPU8.length;
  }
  out(r);
}
