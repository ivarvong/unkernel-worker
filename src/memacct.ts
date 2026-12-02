// SPDX-License-Identifier: MIT
// Isolate memory accounting: the large buffers this isolate holds that we allocate (kernel WebAssembly memories,
// block caches, ImageRange buffers in hand, base images, ballast), sampled every SAMPLE_MS while a kernel lives, with a
// high-water mark. It is our own count, not the runtime's: workerd exposes no isolate heap figure to the Worker.
// Ballast (web exec {ballast}) is a debug probe: extra host-side bytes held to find how much headroom an isolate has.

/** A source of bytes held in this isolate (a cache, a buffer pool); summed by memNow(). */
export type MemSource = () => number;
const sources = new Map<string, MemSource>();
const kernels = new Set<WeakRef<WebAssembly.Memory>>();
const ballast: Uint8Array[] = [];
export const SAMPLE_MS = 100;

export function memSource(name: string, f: MemSource): void { sources.set(name, f); }
export function memKernel(m: WebAssembly.Memory): void { kernels.add(new WeakRef(m)); }

export interface MemNow { total: number; wasm: number; kernels: number; ballast: number; parts: Record<string, number> }
export function memNow(): MemNow {
	let wasm = 0, n = 0;
	for (const r of kernels) { const m = r.deref(); if (m) { wasm += m.buffer.byteLength; n++; } else kernels.delete(r); }
	const parts: Record<string, number> = {};
	let total = wasm;
	for (const [k, f] of sources) { const v = f(); parts[k] = v; total += v; }
	const b = ballast.reduce((s, x) => s + x.byteLength, 0);
	return { total: total + b, wasm, kernels: n, ballast: b, parts };
}

/** High-water marks: one per open window (restore, an exec, a warm create); a sample updates all open windows. */
export interface MemWindow { peak: MemNow; samples: number; t0: number }
const windows = new Set<MemWindow>();
let timer: ReturnType<typeof setInterval> | null = null;
function sample(): void { const m = memNow(); for (const w of windows) { w.samples++; if (m.total > w.peak.total) w.peak = m; } }
export function memOpen(): MemWindow {
	const w: MemWindow = { peak: memNow(), samples: 1, t0: Date.now() };
	windows.add(w);
	timer ??= setInterval(sample, SAMPLE_MS);
	return w;
}
export function memClose(w: MemWindow): { peakMiB: number; wasmMiB: number; ballastMiB: number; kernels: number; partsMiB: Record<string, number>; samples: number; ms: number } {
	sample();
	windows.delete(w);
	if (!windows.size && timer !== null) { clearInterval(timer); timer = null; }
	const mib = (b: number) => Math.round(b / 104857.6) / 10;
	return { peakMiB: mib(w.peak.total), wasmMiB: mib(w.peak.wasm), ballastMiB: mib(w.peak.ballast), kernels: w.peak.kernels, partsMiB: Object.fromEntries(Object.entries(w.peak.parts).map(([k, v]) => [k, mib(v)])), samples: w.samples, ms: Date.now() - w.t0 };
}

/** Ballast: add `mib` MiB, every byte written (so the pages are real), or drop it all. Returns the MiB now held. */
export function ballastAdd(mib: number): number { const b = new Uint8Array(mib << 20); b.fill(0xa5); ballast.push(b); return ballastMiB(); }
export function ballastFree(): void { ballast.length = 0; }
export function ballastMiB(): number { return ballast.reduce((s, x) => s + x.byteLength, 0) / 1048576; }
