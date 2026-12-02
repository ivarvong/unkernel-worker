// SPDX-License-Identifier: MIT
// wasm exec: a guest process (tools/wasmexec/kwrun.c, or `./prog.wasm` through binfmt_misc) sends a WASI preview1
// module over AF_VSOCK port 5556; the host runs it as V8-compiled code in a Worker Loader isolate, loaded at run time
// (the module is the received bytes; the id is their sha256, so a second run reuses the compiled isolate), and the
// module's file/process syscalls go back over the same connection to kwrun, which executes them as real Linux
// syscalls in the guest. The WASI imports that need the guest are JSPI (WebAssembly.Suspending) imports, so the
// program stays synchronous. Clocks, random, args and environ are served on the host. A round trip to the guest
// costs about 0.25 ms, so the shim makes few: writes (any fd), close, times, mode and umask are deferred and sent in
// one frame before the next request that needs a reply; a regular file opened read-only is read 256 KiB at a time
// at an offset kept here; other fds are read 64 KiB at a time; small read-only files arrive whole with their open
// reply; fd_fdstat_get of an fd the program opened is answered from the open. The "kwhost" imports serve what
// WASI preview1 lacks to tools/wasmexec/kwcompat.c (chmod, umask, the mode of open and mkdir, dup).
//
// Off by default: on only when the env has a LOADER binding (Worker Loader) and WASM_EXEC is "1".
import type { KernelInstance } from "../unkernel/js/core/instance.ts";
import type { VsockConnection } from "../unkernel/js/core/vsock.ts";
import { wasiRun } from "./wasi-shim.ts";

export const WASMEXEC_PORT = 5556;
const PONG = new Uint8Array(4);
/** Largest module, bytes (also the largest frame). */
const MAX_WASM = 64 << 20;

interface Loader { get(id: string, cb: () => unknown): { getEntrypoint(): { run(a: unknown): Promise<RunResult> } } }
interface RunResult { code: number; trap: string | null; calls: number; deferred: number; frames: number; memBytes: number; ms: { total: number; sys: number } }

/** Per-isolate counters; index.ts may report the per-command difference. */
export const wasmExecStats = { conns: 0, frames: 0, bytesIn: 0, bytesOut: 0, loads: 0, loadMs: 0, runs: [] as unknown[] };

export function serveWasmExec(vm: KernelInstance, env: unknown): boolean {
	const e = env as { LOADER?: Loader; WASM_EXEC?: string } | undefined;
	if (!e?.LOADER || e.WASM_EXEC !== "1" || !vm.vsock) return false;
	const loader = e.LOADER;
	vm.vsock.listen(WASMEXEC_PORT, (conn) => { void handle(conn, loader).catch((x) => console.log(`[wasmexec] ${String(x)}`)); });
	return true;
}

/** Frames from a vsock byte stream: [u32 len][len bytes]. */
class Frames {
	#r: ReadableStreamDefaultReader<Uint8Array>;
	#buf = new Uint8Array(1 << 16);
	#have = 0;
	#off = 0;
	constructor(r: ReadableStream<Uint8Array>) { this.#r = r.getReader(); }
	async next(): Promise<Uint8Array | null> {
		for (;;) {
			const avail = this.#have - this.#off;
			if (avail >= 4) {
				const len = new DataView(this.#buf.buffer, this.#off, 4).getUint32(0, true);
				if (len > MAX_WASM + (1 << 20)) throw new Error(`frame of ${len} B`);
				if (avail >= 4 + len) { const f = this.#buf.slice(this.#off + 4, this.#off + 4 + len); this.#off += 4 + len; return f; }
				if (4 + len > this.#buf.length) { const nb = new Uint8Array(4 + len + (1 << 16)); nb.set(this.#buf.subarray(this.#off, this.#have)); this.#have = avail; this.#off = 0; this.#buf = nb; }
			}
			const { value, done } = await this.#r.read();
			if (done) return null;
			if (this.#off) { this.#buf.copyWithin(0, this.#off, this.#have); this.#have -= this.#off; this.#off = 0; }
			if (this.#have + value.length > this.#buf.length) { const nb = new Uint8Array(Math.max(this.#buf.length * 2, this.#have + value.length)); nb.set(this.#buf.subarray(0, this.#have)); this.#buf = nb; }
			this.#buf.set(value, this.#have);
			this.#have += value.length;
		}
	}
}

async function sha256hex(b: Uint8Array): Promise<string> {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	return Array.from(h.subarray(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function handle(conn: VsockConnection, loader: Loader): Promise<void> {
	wasmExecStats.conns++;
	const frames = new Frames(conn.readable), writer = conn.writable.getWriter();
	try {
		const hello = await frames.next();
		if (!hello) return;
		wasmExecStats.bytesIn += hello.length;
		const v = new DataView(hello.buffer, hello.byteOffset, hello.byteLength);
		if (v.getUint32(0, true) !== 0) throw new Error("expected HELLO");
		const argc = v.getUint32(4, true), envc = v.getUint32(8, true), wlen = v.getUint32(12, true);
		const strs = hello.subarray(16, hello.length - wlen), wasm = hello.slice(hello.length - wlen);
		const all = new TextDecoder().decode(strs).split("\0");
		const argv = all.slice(0, argc), environ = all.slice(argc, argc + envc);
		const t0 = performance.now();
		const id = "wx-" + await sha256hex(wasm) + "-" + SHIM.length.toString(36);
		const entry = loader.get(id, () => {
			wasmExecStats.loads++;
			return { compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": SHIM, "prog.wasm": { wasm: wasm.buffer } }, globalOutbound: null };
		}).getEntrypoint();
		// One request at a time: the shim awaits each reply before it sends the next request.
		const sys = async (frame: Uint8Array): Promise<Uint8Array> => {
			if (frame.length === 8 && frame[4] === 0xfe && frame[5] === 0xff) return PONG; // kwhost.ping(2): this isolate only
			wasmExecStats.frames++;
			wasmExecStats.bytesOut += frame.length;
			const t = performance.now();
			await writer.write(frame);
			const r = await frames.next();
			vsMs += performance.now() - t;
			if (!r) throw new Error("guest closed");
			wasmExecStats.bytesIn += r.length;
			runIn += r.length; runOut += frame.length;
			return r;
		};
		let vsMs = 0, runIn = 0, runOut = 0;
		const res = await entry.run({ argv, environ, sys });
		wasmExecStats.loadMs += performance.now() - t0 - res.ms.total;
		wasmExecStats.runs.push({ argv0: argv[0], bytes: wlen, ...res, vsockMs: Math.round(vsMs), hostMs: Math.round(performance.now() - t0), runBytesIn: runIn, runBytesOut: runOut });
		if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
		const ex = new Uint8Array(12), ev = new DataView(ex.buffer);
		ev.setUint32(0, 8, true); ev.setUint32(4, 1, true); ev.setUint32(8, res.code, true);
		await writer.write(ex);
	} finally {
		try { await writer.close(); } catch { /* the guest exited first */ }
	}
}

// The loaded isolate's main module: the shim's source (src/wasi-shim.ts) and an entrypoint around it. A bundler
// that keeps function names wraps functions in __name(): defined here, since the text leaves the bundle.
const SHIM = `import { WorkerEntrypoint } from "cloudflare:workers";
import mod from "./prog.wasm";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
const __name = (f) => f;
const wasiRun = ${(wasiRun as (...a: unknown[]) => unknown).toString()};
export default class extends WorkerEntrypoint {
	run(a) { return wasiRun(mod, a, zlib, createHash); }
}
`;
