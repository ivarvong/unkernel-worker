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

interface Loader { get(id: string, f: () => Promise<unknown>): { getEntrypoint(): { run(a: AotArgs): Promise<AotReply>; py(a: PyArgs): Promise<PyReply> } } }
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

// POST /aot/py {"code": "...", "reps": 1..5} | {"script": "cpu_nohash", ...}: unmodified, dynamically linked Alpine 3.21.9
// python3 (ld-musl + libpython3.12 + math.so, each translated by aot4.py with a profile-selected hot set, MASK=0x01ffffff)
// in a Loader isolate with globalOutbound null and one fixed 32 MiB Memory (512 512) per isolate, reused across runs.
// Inputs come from R2 (GOLDEN aot/py32h/*), fetched only when the Loader builds a new isolate, and are sha256-checked
// (fail closed). src/aot/pyrun.js.txt is the syscall host with a read-only VFS (experiments/aot-py64/deploy/mkvfs.mjs).
// A cold (unprofiled) function throws `untranslated pc`, reported as `error` with code null: never a wrong path.
import pyrun from "./aot/pyrun.js.txt";

interface PyBucket { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> }
interface PyArgs { argv: string[]; reps: number }
interface PyRep { code: number | null; error: string | null; stdout: string; stderr: string; truncated: boolean; dateMs: number; stats: unknown }
export interface PyReply { reps: PyRep[]; isolate: string; isolateRun: number }
const PY_PREFIX = "aot/py32h/";
// name in R2 -> [guest ELF path (null = the VFS pack), sha256]
const PY_OBJS: readonly (readonly [string, string | null, string])[] = [
	["lib_ld-musl-aarch64.so.1.wasm", "/lib/ld-musl-aarch64.so.1", "12595a57601066a4b6901712ba776cdba56bd0a060eb3b71b537346094d448fe"],
	["usr_bin_python3.12.wasm", "/usr/bin/python3.12", "a7a29ea239aace09580a400a51024f1905715a92bb831be5266cbf2b274b9b0e"],
	["usr_lib_libpython3.12.so.1.0.wasm", "/usr/lib/libpython3.12.so.1.0", "763c73b0dd998bd3bf4d73d1230e2c741eb78868dd9a787abdfc2ffd7e276b1b"],
	["usr_lib_python3.12_lib-dynload_math.cpython-312-aarch64-linux-musl.so.wasm", "/usr/lib/python3.12/lib-dynload/math.cpython-312-aarch64-linux-musl.so", "9a825ad7be5b075ae8dfab8abd72f0e281e5502139a2d12de95cf2b816748b1a"],
	["vfs.bin", null, "15807fdb7bdfd1c3880355759910dbd4d58df17d08de8274111e302f44b6b8f2"],
];
const PY_MAX_REPS = 5, PY_CODE_MAX = 16384;
const PY_MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
import { runPy, parseVfs, PAGES } from "./pyrun.js";
${PY_OBJS.map(([, rel], i) => rel === null ? `import vfsBin from "./vfs.bin";` : `import m${i} from "./m${i}.wasm";`).join("\n")}
const mods = { ${PY_OBJS.flatMap(([, rel], i) => rel === null ? [] : [`${JSON.stringify(rel)}: m${i}`]).join(", ")} };
const vfs = parseVfs(vfsBin);
let id = null, runs = 0, memory = null;
export default class extends WorkerEntrypoint {
	async py({ argv, reps }) {
		id ??= crypto.randomUUID().slice(0, 8); runs++;
		memory ??= new WebAssembly.Memory({ initial: PAGES, maximum: PAGES });
		const out = [];
		for (let r = 0; r < reps; r++) {
			await new Promise((f) => setTimeout(f, 0));
			const d0 = Date.now();
			const res = runPy({ mods, vfs, argv, memory, now: () => performance.now(), outMax: ${OUT_MAX} });
			await new Promise((f) => setTimeout(f, 0));
			out.push({ ...res, dateMs: Date.now() - d0 });
		}
		return { reps: out, isolate: id, isolateRun: runs };
	}
}`;

async function sha256Hex(b: ArrayBuffer): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

type LoaderModule = string | { wasm: ArrayBuffer } | { data: ArrayBuffer };
async function pyModules(bucket: PyBucket): Promise<Record<string, LoaderModule>> {
	const ents = await Promise.all(PY_OBJS.map(async ([name, rel, sha], i): Promise<[string, LoaderModule]> => {
		const o = await bucket.get(PY_PREFIX + name);
		if (o === null) throw new Error(`R2 ${PY_PREFIX}${name} missing`);
		const b = await o.arrayBuffer(), got = await sha256Hex(b);
		if (got !== sha) throw new Error(`R2 ${PY_PREFIX}${name}: sha256 ${got.slice(0, 16)}, want ${sha.slice(0, 16)}`);
		return rel === null ? ["vfs.bin", { data: b }] : [`m${i}.wasm`, { wasm: b }];
	}));
	return Object.fromEntries([["main.js", PY_MAIN], ["pyrun.js", pyrun], ...ents]);
}

export type PyReq = { kind: "code"; code: string; reps: number } | { kind: "script"; script: "cpu_nohash"; reps: number };

export function parsePyReq(b: unknown): PyReq | string {
	const o = typeof b === "object" && b !== null ? (b as Record<string, unknown>) : {};
	const reps = o.reps === undefined ? 1 : o.reps;
	if (typeof reps !== "number" || !Number.isInteger(reps) || reps < 1 || reps > PY_MAX_REPS) return `reps: 1..${PY_MAX_REPS}`;
	if (o.script === "cpu_nohash") return { kind: "script", script: "cpu_nohash", reps };
	if (typeof o.code === "string" && o.code.length > 0 && o.code.length <= PY_CODE_MAX) return { kind: "code", code: o.code, reps };
	return `code: 1..${PY_CODE_MAX} chars, or script: "cpu_nohash"`;
}

export function pyRun(loader: Loader, bucket: PyBucket, req: PyReq): Promise<PyReply> {
	// Code runs as `python3 -c` (the profiled path; a file without a trailing newline hit a cold function locally).
	const args: PyArgs = { argv: ["/usr/bin/python3", ...(req.kind === "script" ? ["/bench/cpu_nohash.py"] : ["-c", req.code])], reps: req.reps };
	const stub = loader.get("aot-py32h-v2", async () => ({ compatibilityDate: "2026-11-23", mainModule: "main.js", globalOutbound: null, modules: await pyModules(bucket) }));
	return stub.getEntrypoint().py(args);
}
