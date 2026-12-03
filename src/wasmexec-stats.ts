// SPDX-License-Identifier: MIT
// wasm exec's per-isolate counters, apart from wasmexec.ts (cloudflare:workers, the bundled shim) so that
// native-wasi.ts, which only counts, loads under node --test.

/** Per-isolate counters; index.ts may report the per-command difference. */
export const wasmExecStats = { conns: 0, frames: 0, bytesIn: 0, bytesOut: 0, loads: 0, uploads: 0, uploadBytes: 0, frameBufMax: 0, refusals: 0, runs: [] as unknown[] };
