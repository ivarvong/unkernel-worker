// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Ivar Vong
// run.ts: boot a kfault kernel in Node, run commands over the exec channel, print what they
// printed and every injected fault (JSON on the last line).
//
//   node tools-kf/run.ts --kernel K.wasm --distro alpine.erofs [--data IMG [--snapshot]] [--mem 256]
//        [--faults spec.json | --faults-json '<json>'] [--no-net] [--jit] [--out result.json] -- 'cmd' ['cmd' ...]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createKernel, openDisk, openDistroDisk, createImageFromKwsparse, directBackend, NetStack, bundledBoot } from "../js/node.ts";
import { formatFault } from "../js/core/faults.ts";

const argv = process.argv.slice(2);
const dd = argv.indexOf("--");
const opts = dd < 0 ? argv : argv.slice(0, dd);
const cmds = dd < 0 ? [] : argv.slice(dd + 1);
const opt = (n: string) => { const i = opts.indexOf(`--${n}`); return i < 0 ? undefined : opts[i + 1]; };
const flag = (n: string) => opts.includes(`--${n}`);

const kernelPath = opt("kernel")!;
const kbytes = readFileSync(kernelPath);
const faults = opt("faults") ? JSON.parse(readFileSync(opt("faults")!, "utf8")) : opt("faults-json") ? JSON.parse(opt("faults-json")!) : undefined;
const disks = [];
const dataPath = opt("data");
if (dataPath) {
	if (!existsSync(dataPath)) {
		const mod = await WebAssembly.compile(kbytes);
		const b = bundledBoot(mod);
		await createImageFromKwsparse(dataPath, b.datadisk!);
	}
	disks.push(await openDisk(dataPath, { snapshot: flag("snapshot") }));
}
const log = (m: string) => { if (!flag("quiet")) process.stderr.write(m + "\n"); };
let con = "";
const t0 = Date.now();
const vm = await createKernel({
	kernel: kbytes,
	distro: await openDistroDisk(opt("distro")!),
	disks,
	memoryMiB: Number(opt("mem") ?? 256),
	jit: flag("jit"),
	net: flag("no-net") ? undefined : new NetStack({ backend: directBackend(), hostLoopback: true, log }),
	...(faults ? { faults } : {}),
	...(opt("det") ? { deterministic: { seed: Number(opt("det")) } } : {}),
	...(opt("tel") ? { telemetry: { period: Number(opt("tel")) } } : {}),
	onOutput: (b: Uint8Array) => { const s = new TextDecoder().decode(b); con += s; if (con.length > 65536) con = con.slice(-32768); if (flag("console")) process.stderr.write(s); },
	log,
});
const icount = () => {
	const k = (vm as unknown as { kernel: { exports: Record<string, unknown>; memory: WebAssembly.Memory } }).kernel;
	const g = k.exports.wasm_kw_cpu as WebAssembly.Global;
	const dv = new DataView(k.memory.buffer);
	return Number(dv.getBigUint64(dv.getUint32(Number(g.value), true) + 32, true));
};
const results = [];
for (const cmd of cmds) {
	const i0 = icount(), c0 = Date.now();
	const r = await vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: 64 << 20 });
	const res = { cmd, code: r.exitCode, insns: icount() - i0, ms: Date.now() - c0, out: (r.stdout + r.stderr) };
	results.push(res);
	process.stdout.write(`$ ${cmd}\n${res.out}${res.out.endsWith("\n") || !res.out ? "" : "\n"}[exit ${res.code}, ${res.insns} insns, ${res.ms} ms]\n`);
}
const f = (vm as unknown as { faults(): { events: unknown[]; stats: unknown } | undefined }).faults?.();
if (f) for (const e of f.events) process.stdout.write(`[fault] ${formatFault(e as Parameters<typeof formatFault>[0])}\n`);
const det = (vm as unknown as { kernel: { det: { warps: number; quiesces: number; reads: number } | null } }).kernel.det;
const out = { results, faults: f, icount: icount(), wallMs: Date.now() - t0, det: det && { warps: det.warps, quiesces: det.quiesces, reads: det.reads }, console: con.slice(-8192) };
if (opt("out")) writeFileSync(opt("out")!, JSON.stringify(out, null, 1));
await vm.sync?.();
vm.dispose?.({ reason: "done" });
process.stdout.write(JSON.stringify({ faults: f?.stats, icount: out.icount, wallMs: out.wallMs, det: out.det }) + "\n");
process.exit(0);
