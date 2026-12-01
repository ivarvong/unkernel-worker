// h2.mts: boot the prod kernel (speed/tree cf-worker/src/unkernel.wasm) under host Node like the VM DO
// does (UP, interpreter, Alpine erofs, the golden data disk copy-on-write in memory), run commands,
// report wall ms and guest user instructions (struct kw_cpu icount) per command.
//   node h2.mts [--mem 96] [--profile N] [--json OUT] [--console] -- 'cmd' ['ROOT:cmd' ...]
import { readFileSync, writeFileSync } from "node:fs";
const SP = "$S";
const WT = `${SP}/speed/tree`;
const { createKernelOn } = await import(`${WT}/js/core/instance.ts`);
const { nodePlatform } = await import(`${WT}/js/node/platform.ts`);
const { FileBase } = await import(`${WT}/js/node/disk.ts`);
const { BaseDisk, CowDisk } = await import(`${WT}/js/core/block.ts`);
const { directBackend } = await import(`${WT}/js/node/net.ts`);
class BytesBase { size: number; identity: string; #b: Uint8Array; constructor(b: Uint8Array, id: string) { this.#b = b; this.size = b.length; this.identity = id; }
	read(off: number, len: number) { const o = new Uint8Array(len); o.set(this.#b.subarray(off, Math.min(off + len, this.size))); return o; } }
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const cmds = dd >= 0 ? argv.slice(dd + 1) : [], flags = dd >= 0 ? argv.slice(0, dd) : argv;
const opt = (n: string) => { const i = flags.indexOf(`--${n}`); return i >= 0 ? flags[i + 1] : undefined; };
const flag = (n: string) => flags.includes(`--${n}`);
const mem = Number(opt("mem") ?? 96);
const kernelPath = `${WT}/cf-worker/src/unkernel.wasm`;
const module = new WebAssembly.Module(readFileSync(kernelPath));
const data = new CowDisk(new FileBase(opt("data") ?? `${SP}/speed/golden.img`));
const platform = { ...nodePlatform(new URL(`file://${kernelPath}`)), defaultKernel: () => module, defaultMemoryMiB: () => mem };
const tBoot = performance.now();
const con: string[] = [];
const vm = await createKernelOn(platform, {
	jit: false, memoryMiB: mem, distro: new BaseDisk(new BytesBase(new Uint8Array(readFileSync(`${SP}/aot/alpine.erofs`)), "alpine")),
	disks: [data], net: flag("net") ? directBackend() : undefined, log: () => {},
	...(opt("profile") ? { profile: { hz: 0, insns: Number(opt("profile")) } } : {}),
	onOutput: (b: Uint8Array) => { const s = new TextDecoder().decode(b); con.push(s); if (flag("console")) process.stderr.write(b); },
});
const bootMs = performance.now() - tBoot;
const k = vm.kernel;
function icount(): number {
	const g = k.exports.wasm_kw_cpu as WebAssembly.Global; const dv = new DataView(k.memory.buffer);
	const cpu = dv.getUint32(Number(g.value), true); return Number(dv.getBigUint64(cpu + 32, true));
}
const results: unknown[] = [];
for (const c0 of cmds) {
	const root = c0.startsWith("ROOT:"), cmd = root ? c0.slice(5) : c0;
	const i0 = icount(), t0 = performance.now(), d0 = { ...data.stats };
	const r = await vm.exec("/bin/sh", ["-c", cmd], root ? { user: "root" } : {});
	const ms = performance.now() - t0, insns = icount() - i0;
	const rec = { cmd: cmd.slice(0, 200), ms: Math.round(ms), insns, mips: +(insns / ms / 1000).toFixed(1), exit: r.exitCode,
		diskBlocksWritten: (data.stats as any).blocksWritten - (d0 as any).blocksWritten,
		out: (r.stdout + r.stderr).slice(-1500) };
	results.push(rec);
	console.error(`[h2] ${JSON.stringify(rec)}`);
}
const summary = { bootMs: Math.round(bootMs), mem, disk: data.stats, overlayBlocks: data.overlayBlocks, results };
if (opt("profile")) writeFileSync(`${opt("json") ?? "/dev/null"}.profile.json`, JSON.stringify(await vm.profile()));
if (opt("json")) writeFileSync(opt("json")!, JSON.stringify(summary, null, 1));
console.error(`[h2] boot ${summary.bootMs} ms, overlay ${data.overlayBlocks} blocks`);
process.exit(0);
