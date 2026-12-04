// runLinux (src/native-wasi.ts) on a fake task: exit_group's syscall never resolves (as NativeTask.sys), and the
// kernel's release (task.onRelease) must settle the run and let its Instance and Memory be collected.
import { test } from "node:test";
import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";
import { NativeExit, runLinux, type LinuxHost, type LinuxTask } from "../src/native-wasi.ts";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

// A kwlibc-shaped wasm64 module: imports kw.syscall (7 x i64 -> i64), exports a 64-bit memory of 16 pages (1 MiB),
// __heap_base = 1024 and _start_c(i64), which calls getppid (173), then exit_group(7), then traps (unreachable).
const sec = (id: number, body: number[]) => [id, body.length, ...body];
const str = (s: string) => [s.length, ...new TextEncoder().encode(s)];
const i64 = (bytes: number[]) => [0x42, ...bytes];
const call7 = (nr: number[], a0: number[]) => [...i64(nr), ...i64(a0), ...[0, 0, 0, 0, 0].flatMap(() => i64([0])), 0x10, 0, 0x1a];
const body = [0, ...call7([0xad, 0x01], [0]), ...call7([0xde, 0x00], [7]), 0x00, 0x0b];
const WASM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
	...sec(1, [2, 0x60, 7, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 1, 0x7e, 0x60, 1, 0x7e, 0]),
	...sec(2, [1, ...str("kw"), ...str("syscall"), 0, 0]),
	...sec(3, [1, 1]),
	...sec(5, [1, 0x04, 16]),
	...sec(6, [1, 0x7e, 0, 0x42, 0x80, 0x08, 0x0b]),
	...sec(7, [3, ...str("memory"), 2, 0, ...str("__heap_base"), 3, 0, ...str("_start_c"), 0, 1]),
	...sec(10, [1, body.length, ...body])]);
// The Workers lib declares Module abstract (workerd compiles no wasm at run time); this test runs under node, which does.
const Compile = WebAssembly.Module as unknown as new (b: Uint8Array) => WebAssembly.Module;
const mod = new Compile(WASM);
const host: LinuxHost = { noteChild: () => {} };

/** A task whose kernel releases the instance (next macrotask) at syscall `releaseAt`, which never resolves; other syscalls return 0. */
function fakeTask(releaseAt: number | null, seen: WeakRef<ArrayBuffer>[], nrs: number[]): LinuxTask {
	const t: LinuxTask = {
		umem: null, forkRole: null, onRelease: undefined,
		sys(nr: number): Promise<bigint> {
			nrs.push(nr);
			const um = t.umem?.();
			if (um) seen.push(new WeakRef(um.buffer as ArrayBuffer));
			if (nr !== releaseAt) return Promise.resolve(0n);
			setTimeout(() => t.onRelease?.(), 0); // the kernel: wasm_native_release after it took the exit
			return new Promise<bigint>(() => {});
		},
	};
	return t;
}

const collected = async (refs: WeakRef<ArrayBuffer>[]) => {
	for (let i = 0; i < 10 && refs.some((r) => r.deref()); i++) { await new Promise((r) => setTimeout(r, 0)); gc(); }
	return refs.filter((r) => r.deref()).length;
};

test("runLinux settles with exit_group's code when the kernel releases the instance, and drops task.umem and onRelease", async () => {
	const seen: WeakRef<ArrayBuffer>[] = [], nrs: number[] = [], t = fakeTask(94, seen, nrs);
	const code = await runLinux(t, host, mod, ["prog", "a"], ["X=1"]);
	assert.equal(code, 7);
	assert.deepEqual(nrs, [173, 94]);
	assert.equal(t.umem, null);
	assert.equal(t.onRelease, undefined);
	assert.equal(seen.length, 2);
});

test("20 consecutive runs: every run settles and every run's wasm Memory is collected", async () => {
	const seen: WeakRef<ArrayBuffer>[] = [];
	for (let i = 0; i < 20; i++) assert.equal(await runLinux(fakeTask(94, seen, []), host, mod, ["prog"], []), 7);
	assert.equal(seen.length, 40);
	assert.equal(await collected(seen), 0, "a wasm Memory of an exited run is still reachable");
});

test("a release in another syscall (a fatal signal) settles with code 0", async () => {
	const t = fakeTask(173, [], []);
	assert.equal(await runLinux(t, host, mod, ["prog"], []), 0);
	assert.equal(t.umem, null);
});

test("without a release the run stays pending (the kernel's release is what ends it)", async () => {
	const t = fakeTask(94, [], []);
	t.sys = (nr) => nr === 94 ? new Promise<bigint>(() => {}) : Promise.resolve(0n);
	const run = runLinux(t, host, mod, ["prog"], []);
	assert.equal(await Promise.race([run, new Promise((res) => setTimeout(() => res("pending"), 50))]), "pending");
	t.onRelease?.(); // the release, late
	assert.equal(await run, 7);
});

test("NativeExit carries the code", () => {
	const e = new NativeExit(3);
	assert.equal(e.code, 3);
	assert.equal(e.name, "NativeExit");
});
