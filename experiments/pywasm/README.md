# CPython as wasm on the host (probe, 2026-12-02)

- `loader-codegen-probe.js`: what a Worker-Loader isolate may do. In a request: compile wasm from bytes and `eval`/`new Function` fail
  ("Wasm code generation disallowed by embedder", "Code generation from strings disallowed"); instantiating a declared wasm module works;
  at module top level (startup) both are allowed.
- `pyo.js`: Pyodide (npm `pyodide` 314.0.8, CPython 3.14.2) inside a Worker-Loader isolate: `pyodide.asm.wasm` declared as a wasm
  module (substituted for `instantiateStreaming`), stdlib zip/lock served by a patched `fetch`, `process` hidden so Pyodide takes its
  workerd path, init at first RPC (top-level await must resolve synchronously). `/mk` makes a memory snapshot in workerd;
  `?snap` starts from it. Copy pyodide files into `f/` (`asm.bin stdlib.bin pyodide.txt asm.txt lock.txt snap.bin`), `wrangler dev`.
- `pyodide-node.mjs`: same in Node (cold, snapshot, numpy). A Node-made snapshot does not load in workerd (table index out of bounds).
- `run.mjs`/`inst.mjs`: WASI python.wasm under node:wasi; `inst.mjs` times compile vs instantiate vs run from one compiled Module.
- `q3.py`/`q4.py`: OS-service and memory-ceiling probes run through `kwrun`.
Results: ~/.pi/agent/work/2026-12-02-unkernel-pywasm/RESULT.md
