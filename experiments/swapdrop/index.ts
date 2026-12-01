// SPDX-License-Identifier: MIT
// unkernel on Cloudflare Workers. The Linux kernel (unkernel.wasm) is
// instantiated inside a Durable Object; its hvc0 console is bridged to
// WebSockets. workerd cannot compile wasm from bytes at run time, so the
// kernel is a module import (compiled at upload) and the aarch64 JIT is off.
import { DurableObject } from "cloudflare:workers";
import kernelModule from "./unkernel.wasm";
import { createKernelOn, type KernelInstance, type Platform } from "../../js/core/instance.ts";
import { BaseDisk, CowDisk, ZeroBase, type DiskBase } from "../../js/core/block.ts";
import { bundledBoot } from "../../js/core/kernel.ts";
import { decodeKwsparse, gunzipIfNeeded } from "../../js/core/kwsparse.ts";
import { SqlStore } from "./store.ts";
import { coreDevices } from "../../js/core/devices.ts";
import { socketsBackend } from "./net.ts";
import { vclock } from "../../js/core/wasi.ts";
import { JobRunner, type JobSpec } from "./job.ts";
import { exportGolden, importGolden } from "./golden.ts";

const RELEASE = "https://mirror.unkernel.dev/github/pithings/unkernel/releases/download/v0.2.0-261127-3b71fa5";
const MEMORY_MIB = 96;
const SCROLLBACK = 64 * 1024;
/** Most 4 KiB blocks of the data disk in JS memory (dirty or held by the save in flight) before a write waits for a flush (4 MiB). */
const DIRTY_MAX = 1024;
/** How long a VM keeps running with no terminal attached before it is stopped. */
const IDLE_MS = 5 * 60 * 1000;
/** /run/ calls served by this isolate, for the reply. */
let isolateRuns = 0;
/** alpine.erofs for jobs, once per isolate. */
let erofs: Promise<{ bytes: Uint8Array; identity: string }> | undefined;

// workerd's clocks stand still while JavaScript runs and move only at some I/O, so the
// guest's monotonic clock (performance.now() in js/core/wasi.ts) hardly moved: a guest that
// ran 170 s printed timestamps of 0.04 s, its timers did not expire, and it could stall.
// Each guest read now moves the guest's clock at least 50 us past the last one (and never behind
// real time): js/core/wasi.ts vclock. (It used to wrap performance.now itself, for everything in
// the isolate; now only the guest's monotonic clock steps, and the host's job driver sees the real one.)
vclock.minStepMs = 0.05;

/** setImmediate calls made and run, for the stall diagnostics in a /run/ timeout. */
const immediates = { made: 0, ran: 0, lastMadeAt: 0, lastRanAt: 0 };
{
	const g = globalThis as unknown as { setImmediate?: (fn: (...a: unknown[]) => void, ...a: unknown[]) => unknown };
	const orig = g.setImmediate;
	if (orig) g.setImmediate = (fn, ...a) => { immediates.made++; immediates.lastMadeAt = Date.now(); return orig((...b: unknown[]) => { immediates.ran++; immediates.lastRanAt = Date.now(); fn(...b); }, ...a); };
}

const platform: Platform = {
	defaultKernel: () => kernelModule as WebAssembly.Module,
	defaultMemoryMiB: () => MEMORY_MIB,
	devices: coreDevices,
};

/** A whole image held in memory (Alpine's erofs is 4 MiB). */
class BytesBase implements DiskBase {
	size: number;
	identity: string;
	#bytes: Uint8Array;
	constructor(bytes: Uint8Array, identity: string) {
		this.#bytes = bytes;
		this.size = bytes.length;
		this.identity = identity;
	}
	read(off: number, len: number): Uint8Array {
		const out = new Uint8Array(len);
		out.set(this.#bytes.subarray(off, Math.min(off + len, this.size)));
		return out;
	}
}

export class VM extends DurableObject {
	/** The persistent data disk (ext4 "kwdata"): its blocks live in this object's SQLite storage. */
	async #dataDisk(log: (m: string) => void, { journal = false, onMismatch = "clear" }: { journal?: boolean; onMismatch?: "clear" | "refuse" } = {}): Promise<CowDisk> {
		const gz = bundledBoot(kernelModule as WebAssembly.Module).datadisk;
		if (!gz) throw new Error("the kernel bundle has no data disk template");
		const tpl = decodeKwsparse(await gunzipIfNeeded(gz));
		const base = new ZeroBase(tpl.size);
		base.identity = `kwdata:${tpl.size}`;
		const store = new SqlStore(this.ctx.storage, () => tpl.map(), { journal });
		const disk = await new CowDisk(base, { store, log, onError: (e) => log(`[disk] save failed: ${e}`) }).open({ onMismatch });
		// CowDisk keeps written blocks in JS memory until a save to SQLite has committed, and a
		// guest that writes a lot without flushing (its clock, and so ext4's commit timer, stands
		// still while it computes; swap-out never flushes) grew that without bound. A write that
		// finds DIRTY_MAX blocks in memory (dirty, or held by the save in flight) first waits for
		// flushes until fewer are, so the disk's share of the isolate stays near DIRTY_MAX x 4 KiB
		// (plus the requests already accepted). Flushing only after the write let swap-out reach
		// 10,634 blocks (41.5 MiB) with DIRTY_MAX 4096.
		const write = disk.write.bind(disk);
		disk.write = (off, views) => {
			if (disk.mem.size < DIRTY_MAX) {
				const r = write(off, views);
				if (disk.mem.size > this.#diskStats.maxDirty) this.#diskStats.maxDirty = disk.mem.size;
				return r;
			}
			this.#diskStats.forcedFlushes++;
			return (async () => {
				while (disk.mem.size >= DIRTY_MAX) await disk.flush();
				await write(off, views);
			})();
		};
		this.#diskStore = store;
		return disk;
	}

	#diskStore: SqlStore | undefined;
	#diskStats = { forcedFlushes: 0, maxDirty: 0 };

	#vm: Promise<KernelInstance> | undefined;
	#sockets = new Set<WebSocket>();
	#scroll: Uint8Array[] = [];
	#scrollBytes = 0;
	#bootedAt = 0;
	/** Bumped on every boot, so a late exit of an old kernel does not clear a newer one. */
	#gen = 0;

	#say(text: string): void {
		this.#output(new TextEncoder().encode(text));
	}

	#output(bytes: Uint8Array): void {
		const copy = bytes.slice();
		this.#scroll.push(copy);
		this.#scrollBytes += copy.length;
		while (this.#scrollBytes > SCROLLBACK && this.#scroll.length > 1) this.#scrollBytes -= this.#scroll.shift()!.length;
		for (const ws of this.#sockets) {
			try { ws.send(copy); } catch { this.#sockets.delete(ws); }
		}
	}

	async #boot(distro: string, size: { cols: number; rows: number }): Promise<KernelInstance> {
		const gen = ++this.#gen;
		this.#bootedAt = Date.now();
		let disk: BaseDisk | undefined;
		if (distro !== "none") {
			const url = `${RELEASE}/${distro}.erofs`;
			this.#say(`[worker] fetching ${url}\r\n`);
			const r = await fetch(url);
			if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
			disk = new BaseDisk(new BytesBase(new Uint8Array(await r.arrayBuffer()), `${url}#${r.headers.get("etag") ?? ""}`));
		}
		this.#say(`[worker] booting Linux in a Durable Object (${MEMORY_MIB} MiB, interpreter only)\r\n`);
		const vm = await createKernelOn(platform, {
			jit: false,
			memoryMiB: MEMORY_MIB,
			distro: disk,
			net: socketsBackend((m) => console.log(m)),
			consoleSize: size,
			onOutput: (b) => this.#output(b),
			log: (m) => console.log(m),
		}) as KernelInstance;
		vm.exited.then((r) => {
			if (gen !== this.#gen) return;
			this.#say(`\r\n[worker] kernel exited: ${JSON.stringify(r)}\r\n`);
			this.#vm = undefined;
			for (const ws of this.#sockets) ws.close(1000, "kernel exited");
			this.#sockets.clear();
		});
		return vm;
	}

	/**
	 * Boot a kernel on this object's persistent data disk, run `cmds` in it with
	 * vm.exec, then sync and stop it (POST /run/<vm>). One call at a time per object.
	 */
	/** Jobs (POST /job/<vm>): job.ts. They share this object's data disk with /run/. */
	#jobs = new JobRunner({
		ctx: this.ctx,
		platform,
		distro: async () => {
			erofs ??= (async () => {
				const r = await fetch(`${RELEASE}/alpine.erofs`);
				if (!r.ok) throw new Error(`alpine.erofs -> ${r.status}`);
				// A stable identity: a restore checks the base disk against the snapshot's.
				return { bytes: new Uint8Array(await r.arrayBuffer()), identity: `alpine.erofs#${r.headers.get("etag") ?? ""}` };
			})();
			const e = await erofs.catch((err) => { erofs = undefined; throw err; });
			return new BaseDisk(new BytesBase(e.bytes, e.identity));
		},
		dataDisk: (log, opts) => this.#dataDisk(log, opts),
		kernels: () => isolateRuns,
		addKernel: () => { isolateRuns++; },
		runBusy: () => this.#running,
	});

	async jobStart(vm: string, spec: JobSpec): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.start(vm, spec); }
	async jobStatus(id?: string): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.status(id); }
	async jobCancel(id: string): Promise<{ status: number; body: Record<string, unknown> }> { return this.#jobs.cancel(id); }

	/** CI golden disks (golden.ts, ci.ts): copy this object's data disk to R2, or replace it with one from R2. */
	async diskExport(name: string): Promise<Record<string, unknown>> { return this.#golden((b) => exportGolden(this.ctx.storage, b, name)); }
	async diskImport(name: string): Promise<Record<string, unknown>> { return this.#golden((b) => importGolden(this.ctx.storage, b, name)); }
	async #golden(f: (b: R2Bucket) => Promise<object>): Promise<Record<string, unknown>> {
		const bucket = (this.env as { GOLDEN?: R2Bucket }).GOLDEN;
		if (!bucket) return { failed: "no GOLDEN bucket bound" };
		if (this.#running || this.#jobs.running() || this.#vm) return { failed: "busy: a run, job or terminal is using this vm" };
		this.#running = true;
		this.#runningUntil = Date.now() + 600000;
		try { return { ...(await f(bucket)) }; } catch (e) { return { failed: String((e as Error).message ?? e) }; } finally { this.#running = false; }
	}

	/** A /run/ is in progress in this instance (a caller that went away does not stop it). */
	#running = false;
	#runningUntil = 0;

	async selftest(cmds: string[] = ["uname -a"], memoryMiB = MEMORY_MIB, timeoutSec = 600, probeMiB = 0): Promise<Record<string, unknown>> {
		// A job owns this object's disk until it ends, also between its hops (no kernel up then).
		const job = this.#jobs.running();
		if (job) return { failed: `busy: job ${job.id} is running on this vm (GET /job/<vm>/${job.id})` };
		if (this.#running) {
			// A run past its deadline that never returned (from a version without one) is wedged: reset; the Worker retries.
			if (Date.now() > this.#runningUntil + 120000) this.ctx.abort("recycle stale run");
			return { failed: "busy: another run is still in progress on this vm" };
		}
		this.#running = true;
		this.#runningUntil = Date.now() + timeoutSec * 1000;
		try { return await this.#selftest(cmds, memoryMiB, this.#runningUntil, probeMiB); } finally { this.#running = false; }
	}

	async #selftest(cmds: string[], memoryMiB: number, deadline: number, probeMiB: number): Promise<Record<string, unknown>> {
		// One run per isolate. A stopped kernel stays parked in its idle wait (kernel.ts stop()), so
		// its guest memory is never freed, and the next run in the same isolate hit the memory limit
		// on its first disk writes. ctx.abort() keeps the isolate, so exhaust memory on purpose:
		// the runtime resets the isolate and the Worker retries the run on a fresh one.
		if (isolateRuns > 0) {
			const hog: Uint8Array[] = [];
			for (;;) hog.push(new Uint8Array(16 << 20).fill(1));
		}
		const t0 = Date.now();
		const out: Record<string, unknown> = { at: new Date(t0).toISOString(), memoryMiB, isolateRun: ++isolateRuns, results: [] as unknown[] };
		const logs: string[] = [];
		out.logs = logs;
		// The guest console (kernel messages: OOM kills, hung tasks), last 4 KiB, for the reply.
		let con = "";
		const dec = new TextDecoder();
		try {
			const r = await fetch(`${RELEASE}/alpine.erofs`);
			const disk = new BaseDisk(new BytesBase(new Uint8Array(await r.arrayBuffer()), "selftest"));
			const data = await this.#dataDisk((m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); });
			const vm = await createKernelOn(platform, {
				jit: false, memoryMiB, distro: disk, net: socketsBackend((m) => logs.push(m)),
				disks: [data],
				onOutput: (b) => { con += dec.decode(b, { stream: true }); if (con.length > 8192) con = con.slice(-4096); },
				log: (m) => { if (logs.length < 40) logs.push(m.slice(0, 200)); },
			}) as KernelInstance;
			out.bootMs = Date.now() - t0;
			for (const cmd of cmds) {
				const t = Date.now();
				const entry: Record<string, unknown> = { cmd, state: "running" };
				(out.results as unknown[]).push(entry);
				// A guest that waits on nothing (a socket that never answers) uses no CPU, so no limit
				// ends it: give up on the command after timeoutSec of wall time.
				const left = deadline - Date.now();
				const res = left > 0 ? await within(vm.exec("/bin/sh", ["-c", cmd]), left) : undefined;
				if (!res) {
					const ps = await within(vm.exec("/bin/sh", ["-c", "ps -o pid,stat,time,args | tail -15"]), 20000);
					let k: unknown;
					try { const st = vm.stats() as unknown as Record<string, unknown>; const kk = (vm as unknown as { kernel?: { block?: { inflight: number; done: unknown[] }; idleWake?: unknown; result?: unknown; resumers?: Map<unknown, unknown>; input?: unknown[] } }).kernel;
						k = { switches: st.switches, idles: st.idles, yields: st.yields, uptimeMs: st.uptimeMs, blockInflight: kk?.block?.inflight, blockDone: kk?.block?.done.length, idleWaiting: !!kk?.idleWake, block: st.block, immediates: { ...immediates, now: Date.now() }, result: kk?.result ? String(JSON.stringify(kk.result)).slice(0, 300) : null, resumers: kk?.resumers?.size, hostIrqs: (() => { try { const kx = (vm as unknown as { kernel: { irqAddr?: number; dv(): DataView } }).kernel; return kx.irqAddr === undefined ? null : kx.dv().getUint32(kx.irqAddr, true); } catch (e) { return String(e); } })() }; } catch (e) { k = String(e); }
					Object.assign(entry, { state: "timeout", ms: Date.now() - t, out: ps ? (ps.stdout + ps.stderr).trim().slice(-1500) : "(ps did not answer)",
						host: { kernel: k, disk: { ...data.stats, saving: !!data.saving, dirty: data.dirty.size, mem: data.mem.size, loading: data.loading.size, busy: data.busy.size, flushSeq: data.flushes.flushSeq, flushedSeq: data.flushes.flushedSeq, store: this.#diskStore?.stats, ...this.#diskStats } } });
					break;
				}
				Object.assign(entry, { state: "done", ms: Date.now() - t, code: res.exitCode, out: (res.stdout + res.stderr).trim().slice(-2000) });
			}
			// The host-side sync() alone lost a file written just before it (seen locally): flush in the guest first.
			await within(vm.exec("/bin/sync"), 60000);
			out.synced = await vm.sync();
			out.disk = { ...data.stats, memBytes: data.memBytes, store: this.#diskStore?.stats, ...this.#diskStats };
			// Headroom probe (job.probeMiB): with the guest still resident, allocate and touch that much more.
			if (probeMiB > 0) {
				const held: Uint8Array[] = [];
				for (let i = 0; i < probeMiB; i += 4) held.push(new Uint8Array(4 << 20).fill(1));
				out.probeOkMiB = held.length * 4;
			}
			vm.stop();
			out.done = true;
		} catch (e) {
			out.error = String((e as Error).stack ?? e).slice(0, 600);
		}
		out.console = con.slice(-4096);
		out.elapsedMs = Date.now() - t0;
		return out;
	}

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (req.headers.get("upgrade") !== "websocket") {
			return Response.json({ running: !!this.#vm, sockets: this.#sockets.size, bootedAt: this.#bootedAt || null });
		}
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		server.accept();
		server.binaryType = "arraybuffer";
		const size = { cols: Number(url.searchParams.get("cols")) || 80, rows: Number(url.searchParams.get("rows")) || 24 };
		const distro = url.searchParams.get("distro") === "none" ? "none" : "alpine";
		for (const chunk of this.#scroll) server.send(chunk);
		this.#sockets.add(server);
		void this.ctx.storage.deleteAlarm();
		this.#vm ??= this.#boot(distro, size);
		const vm = this.#vm;
		vm.catch((e) => {
			this.#say(`\r\n[worker] boot failed: ${(e as Error).stack ?? e}\r\n`);
			if (this.#vm === vm) this.#vm = undefined;
		});
		server.addEventListener("message", (ev) => {
			void vm.then((k) => {
				if (typeof ev.data === "string") {
					let m: { resize?: { cols: number; rows: number }; ping?: number };
					try { m = JSON.parse(ev.data); } catch { return; }
					if (m?.resize) k.resize(m.resize.cols, m.resize.rows);
					else if (m?.ping) server.send(JSON.stringify({ pong: m.ping }));
				} else {
					k.write(new Uint8Array(ev.data as ArrayBuffer));
				}
			}, () => {});
		});
		const gone = () => {
			if (!this.#sockets.delete(server)) return;
			// Last terminal gone: stop the kernel after IDLE_MS unless someone reconnects (see alarm()).
			if (this.#sockets.size === 0 && this.#vm) void this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
		};
		server.addEventListener("close", gone);
		server.addEventListener("error", gone);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Idle stop: with no terminal attached since the grace period began, stop the kernel; the next socket boots a fresh one. */
	async alarm(): Promise<void> {
		// A job's hop (job.ts), else the terminal's idle stop.
		if (await this.#jobs.alarm()) return;
		if (this.#sockets.size > 0 || !this.#vm) return;
		const vm = this.#vm;
		this.#vm = undefined;
		this.#gen++;
		this.#scroll = [];
		this.#scrollBytes = 0;
		this.#bootedAt = 0;
		try { await (await vm).stop({ code: 0, reason: "idle" }); } catch { /* boot had failed; nothing to stop */ }
		console.log("[worker] idle: kernel stopped");
	}
}

/** p, or undefined if it has not settled within ms. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try { return await Promise.race([p, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]); }
	finally { clearTimeout(timer); }
}

/** Compare two strings without an early exit on the first difference. */
function sameToken(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
	let d = x.length ^ y.length;
	for (let i = 0; i < x.length; i++) d |= x[i]! ^ (y[i % (y.length || 1)] ?? 0);
	return d === 0;
}

interface Env { VM?: DurableObjectNamespace; RUN_TOKEN?: string; VM_TOKEN?: string }

export default {
	async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		const ns = ((ctx as unknown as { exports?: { VM?: DurableObjectNamespace } }).exports?.VM ?? env.VM) as DurableObjectNamespace<VM> | undefined;
		if (!ns) return new Response("no VM namespace\n", { status: 500 });
		// POST /run/<vm> {"cmds": [...], "memoryMiB": 72}: scripted runs on a persistent disk. Off unless the RUN_TOKEN secret is set.
		const run = /^\/run\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		if (run) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (req.method !== "POST") return new Response("POST only\n", { status: 405 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			let job: { cmds?: string[]; memoryMiB?: number; timeoutSec?: number; probeMiB?: number };
			try { job = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
			if (job.cmds !== undefined && !(Array.isArray(job.cmds) && job.cmds.every((c) => typeof c === "string"))) return new Response("cmds: string[]\n", { status: 400 });
			const call = async (): Promise<Record<string, unknown>> => {
				for (let attempt = 0; ; attempt++) {
					const t = Date.now();
					const stub = ns.get(ns.idFromName(`run-${run[1]}`));
					try { const r = await stub.selftest(job.cmds, job.memoryMiB, typeof job.timeoutSec === "number" && job.timeoutSec > 0 ? Math.min(job.timeoutSec, 3600) : 600, Math.max(0, Math.min(Number(job.probeMiB) || 0, 256))); return { ...r, recycles: attempt }; }
					catch (e) {
						const msg = String((e as Error).message ?? e);
						// A memory reset within a few seconds is selftest() recycling a used isolate, before any command ran.
						if (((msg.includes("memory limit") && Date.now() - t < 5000) || msg.includes("recycle stale run")) && attempt < 3) continue;
						return { failed: msg, recycles: attempt };
					}
				}
			};
			// Long runs: send the headers now and a newline every 20 s, so the connection is never idle; the JSON follows.
			const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
			const w = writable.getWriter(), enc = new TextEncoder();
			const tick = setInterval(() => { void w.write(enc.encode("\n")).catch(() => {}); }, 20000);
			ctx.waitUntil(call().then(async (r) => {
				clearInterval(tick);
				try { await w.write(enc.encode(JSON.stringify(r) + "\n")); await w.close(); } catch { /* client gone */ }
			}));
			return new Response(readable, { headers: { "content-type": "application/json" } });
		}
		// /job/<vm>[/<id>]: long jobs with save-and-resume across invocations (job.ts). Behind RUN_TOKEN.
		const jm = /^\/job\/([A-Za-z0-9_-]{1,64})(?:\/(j-[a-z0-9]+-[a-f0-9]{6}))?$/.exec(url.pathname);
		if (jm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const stub = ns.get(ns.idFromName(`run-${jm[1]}`));
			let r: { status: number; body: Record<string, unknown> };
			if (req.method === "POST" && !jm[2]) {
				let spec: JobSpec;
				try { spec = await req.json(); } catch { return new Response("bad JSON\n", { status: 400 }); }
				if (!Array.isArray(spec?.cmds) || !spec.cmds.length || !spec.cmds.every((c) => typeof c === "string")) return new Response("cmds: non-empty string[]\n", { status: 400 });
				r = await stub.jobStart(jm[1]!, spec);
			} else if (req.method === "GET") r = await stub.jobStatus(jm[2]);
			else if (req.method === "DELETE" && jm[2]) r = await stub.jobCancel(jm[2]);
			else return new Response("method not allowed\n", { status: 405 });
			return Response.json(r.body, { status: r.status });
		}
		// /ci/...: CI runs over many VMs, served by the unkernel-ci Worker (src/ci.ts, ci-worker/). Behind RUN_TOKEN there.
		if (url.pathname.startsWith("/ci/")) {
			const ci = (env as { CI_WORKER?: Fetcher }).CI_WORKER;
			return ci ? ci.fetch(req) : new Response("not found\n", { status: 404 });
		}
		const m = /^\/vm\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
		if (!m) return new Response("not found\n", { status: 404 });
		// The terminal is a shell on the VM: only with ?t=<VM_TOKEN>, and never when the secret is unset.
		if (!env.VM_TOKEN || !sameToken(url.searchParams.get("t") ?? "", env.VM_TOKEN)) return new Response("unauthorized\n", { status: 401 });
		return ns.get(ns.idFromName(m[1]!)).fetch(req);
	},
};
