// SPDX-License-Identifier: MIT
// The VM's isolate (Worker Loader): kernel + interpreter + JS glue + the translated modules of the image, all declared
// in this isolate's WorkerCode (byhash.ts), so nothing is compiled from bytes at run time. This isolate owns guest RAM
// and CPU; the Durable Object that loaded it owns SQLite (the data disk), R2 and the network, reached through `relay`.
// Bundled on its own (tools/aot/bundle-vmhost.sh) and stored in R2 at glue/<sha256>.js, imported by nothing else.
import { WorkerEntrypoint } from "cloudflare:workers";
import kernel from "./kernel.wasm";
import mods from "./mods.js";
import { createKernelOn, type KernelInstance, type Platform } from "../unkernel/js/core/instance.ts";
import { BaseDisk, type BlockDevice, type DiskBase } from "../unkernel/js/core/block.ts";
import { coreDevices } from "../unkernel/js/core/devices.ts";

/** The DO side of the data disk and of one syscall-sized round trip (byhash.ts DiskRelay). */
export interface Relay {
	read(off: number, len: number): Promise<Uint8Array>;
	write(off: number, data: Uint8Array): Promise<void>;
	flush(): Promise<void>;
	ping(): Promise<number>;
}

export interface VmArgs { cmds: string[]; memoryMiB: number; base: Uint8Array; baseId: string; diskSize: number; pings: number; timeoutMs: number }
export interface RelayStats { reads: number; readBytes: number; readMs: number; writes: number; writeBytes: number; writeMs: number; flushes: number; flushMs: number }
export interface VmResult {
	bootMs: number;
	results: { cmd: string; ms: number; code: number | null; out: string }[];
	relay: RelayStats;
	ping: { n: number; totalMs: number; perCallMs: number; localPerCallUs: number };
	translated: unknown;
	modules: number;
	memory: { guestBytes: number };
}

class Bytes implements DiskBase {
	size: number;
	identity: string;
	#b: Uint8Array;
	constructor(b: Uint8Array, id: string) { this.#b = b; this.size = b.length; this.identity = id; }
	read(off: number, len: number): Uint8Array { const o = new Uint8Array(len); o.set(this.#b.subarray(off, Math.min(off + len, this.size))); return o; }
}

/** The data disk as a BlockDevice whose every read/write is one RPC to the DO (which keeps the SQLite CowDisk). */
class RelayDisk implements BlockDevice {
	readonly persistent = true;
	constructor(readonly size: number, private readonly relay: Relay, readonly st: RelayStats) {}
	async read(off: number, views: Uint8Array[]): Promise<void> {
		const len = views.reduce((a, v) => a + v.length, 0), t = Date.now();
		const b = await this.relay.read(off, len);
		this.st.reads++; this.st.readBytes += len; this.st.readMs += Date.now() - t;
		views.reduce((o, v) => { v.set(b.subarray(o, o + v.length)); return o + v.length; }, 0);
	}
	async write(off: number, views: Uint8Array[]): Promise<void> {
		const len = views.reduce((a, v) => a + v.length, 0), buf = new Uint8Array(len), t = Date.now();
		views.reduce((o, v) => { buf.set(v, o); return o + v.length; }, 0);
		await this.relay.write(off, buf);
		this.st.writes++; this.st.writeBytes += len; this.st.writeMs += Date.now() - t;
	}
	async flush(): Promise<void> { const t = Date.now(); await this.relay.flush(); this.st.flushes++; this.st.flushMs += Date.now() - t; }
}

const platform: Platform = { defaultKernel: () => kernel, defaultMemoryMiB: () => 64, devices: coreDevices };

const within = <T>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

export default class VmHost extends WorkerEntrypoint {
	async run(a: VmArgs, relay: Relay): Promise<VmResult> {
		const st: RelayStats = { reads: 0, readBytes: 0, readMs: 0, writes: 0, writeBytes: 0, writeMs: 0, flushes: 0, flushMs: 0 };
		// The cost of one syscall-level exit to the DO (an empty RPC) vs an in-isolate call.
		const tp = Date.now();
		for (let i = 0; i < a.pings; i++) await relay.ping();
		const pingMs = Date.now() - tp;
		const fn = (x: number): number => x + 1;
		const t1 = performance.now();
		let s = 0;
		for (let i = 0; i < 1e6; i++) s = fn(s);
		const localUs = ((performance.now() - t1) * 1000) / 1e6;
		await relay.ping();
		const t0 = Date.now();
		const vm = await createKernelOn(platform, {
			jit: mods.length > 0, translated: mods, memoryMiB: a.memoryMiB,
			distro: new BaseDisk(new Bytes(a.base, a.baseId)),
			disks: [new RelayDisk(a.diskSize, relay, st)],
			log: () => {},
		}) as KernelInstance;
		await relay.ping();
		const bootMs = Date.now() - t0;
		const results: VmResult["results"] = [];
		for (const cmd of a.cmds) {
			// This isolate's clock moves only at I/O, and a CPU-bound guest does none: read it right after a round trip.
			await relay.ping();
			const t = Date.now();
			const r = await within(vm.exec("/bin/sh", ["-c", cmd], { maxBuffer: 1 << 16 }), a.timeoutMs);
			await relay.ping();
			results.push({ cmd, ms: Date.now() - t, code: r ? r.exitCode : null, out: r ? (r.stdout + r.stderr).trim().slice(-1500) : "(timeout)" });
			if (!r) break;
		}
		await within(vm.exec("/bin/sync"), 30000);
		await within(vm.sync(), 30000);
		const stats = vm.stats() as unknown as { translated?: unknown };
		const guestBytes = vm.memoryMiB * 1048576;
		await vm.stop();
		return { bootMs, results, relay: st, ping: { n: a.pings, totalMs: pingMs, perCallMs: a.pings ? pingMs / a.pings : 0, localPerCallUs: +localUs.toFixed(4) + (s & 0) }, translated: stats.translated ?? null, modules: mods.length, memory: { guestBytes } };
	}
}
