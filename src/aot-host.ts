// SPDX-License-Identifier: MIT
// POST /aot {"prog": "bench32" | "lua", "args": [...], "reps": 1..8}: run an unmodified aarch64 static ELF, translated
// ahead of time to wasm (experiments/kwnative-git/aot: aot3.py ABI3, masked 32 MiB arena 0x01ffffff, memory 512 512),
// in a Worker Loader isolate with no guest and no network (globalOutbound null). src/aot/aotrun.js.txt is the
// syscall host (pure JS; the same file runs under node). One 32 MiB Memory per isolate run, reused across reps.
// Timing: the isolate's clock does not advance during compute, so each rep ends with a 0 ms timer (an event that
// advances it); the reply carries Date.now and performance.now deltas per rep, and the caller also has HTTP wall.
import benchWasm from "./aot/bench32.M32.wasm.bin";
import benchElf from "./aot/bench32.a64.bin";
import luaWasm from "./aot/lua.M32.wasm.bin";
import luaElf from "./aot/lua.a64.bin";
import aotrun from "./aot/aotrun.js.txt";

interface Loader { get(id: string, f: () => Promise<unknown>): { getEntrypoint(): { run(a: AotArgs): Promise<AotReply> } } }
type Prog = "bench32" | "lua";
interface AotArgs { argv: string[]; reps: number }
interface AotRep { code: number; error: string | null; dateMs: number; perfMs: number; out: string; st: unknown; memBytes: number }
interface AotReply { reps: AotRep[]; isolate: string; isolateRun: number }

const PROGS: Record<Prog, { wasm: ArrayBuffer; elf: ArrayBuffer }> = { bench32: { wasm: benchWasm, elf: benchElf }, lua: { wasm: luaWasm, elf: luaElf } };
const MAX_REPS = 8, MAX_ARGS = 16, MAX_ARG = 4096, OUT_MAX = 65536;

const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
import mod from "./prog.wasm";
import elf from "./elf.bin";
import { runAot, PAGES } from "./aotrun.js";
let id = null, runs = 0, memory = null;
export default class extends WorkerEntrypoint {
	async run({ argv, reps }) {
		id ??= crypto.randomUUID().slice(0, 8); runs++;
		memory ??= new WebAssembly.Memory({ initial: PAGES, maximum: PAGES });
		const out = [];
		for (let r = 0; r < reps; r++) {
			await new Promise((f) => setTimeout(f, 0));
			const d0 = Date.now(), p0 = performance.now(); let s = "";
			const res = runAot({ mod, elf: new Uint8Array(elf), argv, memory, now: () => performance.now(), write: (x) => { if (s.length < ${OUT_MAX}) s += x; } });
			await new Promise((f) => setTimeout(f, 0));
			out.push({ ...res, out: s, dateMs: Date.now() - d0, perfMs: performance.now() - p0 });
		}
		return { reps: out, isolate: id, isolateRun: runs };
	}
}`;

export function isProg(x: unknown): x is Prog { return x === "bench32" || x === "lua"; }

export async function aotRun(loader: Loader, prog: Prog, argv: string[], reps: number): Promise<AotReply> {
	if (!Number.isInteger(reps) || reps < 1 || reps > MAX_REPS) throw new Error(`reps ${reps}: 1..${MAX_REPS}`);
	if (argv.length > MAX_ARGS || argv.some((a) => a.length > MAX_ARG)) throw new Error(`argv: at most ${MAX_ARGS} of ${MAX_ARG} B`);
	const p = PROGS[prog];
	return loader.get(`aot-${prog}-v1`, async () => ({
		compatibilityDate: "2026-11-23", mainModule: "main.js", globalOutbound: null,
		modules: { "main.js": MAIN, "aotrun.js": aotrun, "prog.wasm": { wasm: p.wasm }, "elf.bin": { data: p.elf } },
	})).getEntrypoint().run({ argv: [prog, ...argv], reps });
}
