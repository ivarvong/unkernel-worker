// SPDX-License-Identifier: MIT
// Wasm-native kwrun: on a kernel with kwnative.c (unkernel/js/core/native.ts), an exec of tools/wasmexec/kwrun
// (known by its GNU build-id) does not interpret kwrun's arm64 code. This launcher runs in its place, as that
// task: it reads its own argv and environ from /proc/self, opens the wasm program, and if the Worker was bundled
// with that module (src/native-tools.ts, by sha256) runs it right here, in the kernel's isolate. Two kinds:
//
// - A module that imports "kw" "syscall" is a Linux program (tools/kwlibc: musl for wasm64 with the kernel's
//   own ABI). It gets its argv, environ and auxv in its memory and runs; each syscall goes to the kernel as it
//   is, pointers included, because the task's user memory IS the module's memory (a direct task: the kernel's
//   uaccess copies from and to it). There is nothing to translate and no table of syscalls here.
// - Any other module is a WASI program and runs under the shim of wasm exec (src/wasi-shim.ts). The shim's
//   requests are kwrun's wire format; here they are answered by Linux syscalls of the task itself, with a
//   scratch buffer as its user memory.
//
// Either way a syscall costs two stack switches and the kernel's own work: no vsock, no proxy process, no other
// isolate (hillclimb/README.md).
//
// A program the bundle does not hold cannot run here (workerd compiles no wasm at run time): the launcher execs
// `<kwrun>-proxy`, the same kwrun under another build-id, which is interpreted and takes the wasm exec path
// (src/wasmexec.ts) or fails as kwrun does when that is off.
//
// The launcher's own user memory (the scratch buffer): [4K, 12K) two paths, [12K, 16K) structs, [16K, end) data.
//
// Off unless the NATIVE_EXEC var is "1"; inert on a kernel without kwnative.c (it never asks).
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import type { NativeHost, NativeModule, NativeTask } from "../unkernel/js/core/native.ts";
import { wasiRun } from "./wasi-shim.ts";
import { wasmExecStats } from "./wasmexec-stats.ts";

/** tools/wasmexec/kwrun.c linked with -Wl,--build-id=0x... ("kwrun-native-v1\0"). */
export const KWRUN_BUILD_ID = "6b7772756e2d6e61746976652d763100";

// arm64 syscall numbers
const NR = { getcwd: 17, dup: 23, dup3: 24, fcntl: 25, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37, renameat: 38, ftruncate: 46, fchmod: 52, fchmodat: 53,
	chdir: 49, fchdir: 50, openat: 56, close: 57, pipe2: 59, getdents64: 61, lseek: 62, read: 63, write: 64, pread64: 67, pwrite64: 68, readlinkat: 78, newfstatat: 79, fstat: 80, fsync: 82,
	utimensat: 88, exit_group: 94, rt_sigaction: 134, rt_sigprocmask: 135, setpgid: 154, setsid: 157, umask: 166, clone: 220, execve: 221, wait4: 260 } as const;
const O = { WRONLY: 1, RDWR: 2, CREAT: 0o100, EXCL: 0o200, TRUNC: 0o1000, APPEND: 0o2000, NONBLOCK: 0o4000, SYNC: 0o4010000, DIRECTORY: 0o40000, NOFOLLOW: 0o100000, CLOEXEC: 0o2000000 };
const AT_FDCWD = -100, AT_SYMLINK_NOFOLLOW = 0x100, AT_REMOVEDIR = 0x200, AT_SYMLINK_FOLLOW = 0x400;
const F_DUPFD = 0, F_GETFD = 1, F_SETFD = 2, F_GETFL = 3, F_DUPFD_CLOEXEC = 1030;
const ENOENT = 2, EINTR = 4, EBADF = 9, E2BIG = 7, EACCES = 13, ENOTDIR = 20;
/** kwlibc's posix_spawn (tools/kwlibc/overlay/src/process/wasm64/posix_spawn.c): a syscall number the kernel never sees. */
const KW_SYS_SPAWN = 0x6b7700;
const P0 = 4096, P1 = 8192, S = 12288, D = 16384, DMAX = 256 << 10;
const WHOLE_MAX = 256 << 10;
const OP = { EXIT: 1, WRITEV: 2, READ: 3, PREAD: 4, PWRITE: 5, OPENAT: 6, CLOSE: 7, SEEK: 8, FSTAT: 9, FSTATAT: 10, GETDENTS: 11, MKDIRAT: 12, UNLINKAT: 13, RENAMEAT: 14,
	GETFL: 15, READLINKAT: 16, FTRUNCATE: 17, FSYNC: 18, BATCH: 19, CHMOD: 20, UTIMENS: 21, DUP: 22, SYMLINKAT: 23, LINKAT: 24, UMASK: 25, PING: 0xfffe };

const enc = new TextEncoder(), dec = new TextDecoder();
type Reply = { ret: number; data?: Uint8Array };

/** The task's syscalls, and kwrun's requests (tools/wasmexec/kwrun.c one()) in terms of them. */
class Sys {
	readonly t: NativeTask;
	readonly dmax = DMAX;
	/** The launcher's user memory: the kernel copies from and to it (task.umem), so an offset is the address. */
	readonly mem = new Uint8Array(D + DMAX);
	constructor(t: NativeTask) { this.t = t; t.umem = () => this.mem; }
	ua(off: number): number { return off; }
	put(off: number, src: Uint8Array): void { this.mem.set(src, off); }
	get(off: number, len: number, dst: Uint8Array, at: number): void { dst.set(this.mem.subarray(off, off + len), at); }
	bytes(off: number, len: number): Uint8Array { return this.mem.slice(off, off + len); }
	async call(nr: number, ...a: (number | bigint)[]): Promise<number> {
		for (;;) { const r = Number(await this.t.sys(nr, ...a)); if (r !== -EINTR) return r; }
	}
	/** A NUL-terminated path at bounce offset `at`; -E2BIG if it does not fit. */
	path(at: number, p: Uint8Array): number {
		const end = p.indexOf(0), n = end < 0 ? p.length : end;
		if (n >= 4096) return -E2BIG;
		const b = new Uint8Array(n + 1); b.set(p.subarray(0, n));
		this.put(at, b);
		return this.ua(at);
	}
	async writeAll(fd: number, d: Uint8Array, pos = -1n): Promise<number> {
		for (let o = 0; o < d.length;) {
			const n = Math.min(d.length - o, this.dmax);
			this.put(D, d.subarray(o, o + n));
			const r = pos < 0n ? await this.call(NR.write, fd, this.ua(D), n) : await this.call(NR.pwrite64, fd, this.ua(D), n, pos + BigInt(o));
			if (r < 0) return r;
			if (r === 0) break;
			o += r;
		}
		return d.length;
	}
	/** Up to n bytes into `out` at `at`: one read for a stream (pos < 0), as many as it takes at an offset. */
	async readInto(fd: number, n: number, pos: bigint, out: Uint8Array, at: number): Promise<number> {
		let got = 0;
		while (got < n) {
			const k = Math.min(n - got, this.dmax);
			const r = pos < 0n ? await this.call(NR.read, fd, this.ua(D), k) : await this.call(NR.pread64, fd, this.ua(D), k, pos + BigInt(got));
			if (r < 0) return got ? got : r;
			if (r === 0) break;
			this.get(D, r, out, at + got);
			got += r;
			if (pos < 0n || r < k) break;
		}
		return got;
	}
	/** The 64-byte stat payload (kwrun.c statout) of the arm64 struct stat at bounce offset S. */
	statOut(): Uint8Array {
		const s = this.bytes(S, 128), v = new DataView(s.buffer), o = new Uint8Array(64), w = new DataView(o.buffer);
		w.setBigUint64(0, v.getBigUint64(0, true), true); w.setBigUint64(8, v.getBigUint64(8, true), true);
		w.setUint32(16, v.getUint32(16, true), true); w.setUint32(20, v.getUint32(24, true), true);
		w.setUint32(24, v.getUint32(20, true), true); w.setUint32(28, v.getUint32(28, true), true);
		w.setBigUint64(32, v.getBigUint64(48, true), true);
		for (const [to, from] of [[40, 72], [48, 88], [56, 104]] as const) w.setBigUint64(to, v.getBigUint64(from, true) * 1000000000n + v.getBigUint64(from + 8, true), true);
		return o;
	}
	async fstat(fd: number): Promise<Uint8Array | number> { const r = await this.call(NR.fstat, fd, this.ua(S)); return r < 0 ? r : this.statOut(); }
	/** A whole file by path, for /proc/self/cmdline and environ. */
	async slurp(path: string): Promise<Uint8Array | number> {
		const fd = await this.call(NR.openat, AT_FDCWD, this.path(P0, enc.encode(path)), O.CLOEXEC);
		if (fd < 0) return fd;
		const parts: Uint8Array[] = []; let n = 0;
		for (;;) { const r = await this.call(NR.read, fd, this.ua(D), this.dmax); if (r <= 0) break; parts.push(this.bytes(D, r)); n += r; }
		await this.call(NR.close, fd);
		if (parts.length === 1) return parts[0]!;
		const all = new Uint8Array(n); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
		return all;
	}

	async one(op: number, b: Uint8Array): Promise<Reply> {
		const v = new DataView(b.buffer, b.byteOffset, b.byteLength), u32 = (o: number) => v.getUint32(o, true), i32 = (o: number) => v.getInt32(o, true);
		const ret = async (p: Promise<number>): Promise<Reply> => ({ ret: await p });
		const two = (at: number): [number, number] => { const z = b.indexOf(0, at); return [this.path(P0, b.subarray(at, z < 0 ? b.length : z)), this.path(P1, b.subarray(z < 0 ? b.length : z + 1))]; };
		switch (op) {
		case OP.EXIT: await this.t.sys(NR.exit_group, u32(0)); return { ret: 0 };
		case OP.WRITEV: {
			for (let o = 0; o + 8 <= b.length;) { const fd = u32(o), n = u32(o + 4), r = await this.writeAll(fd, b.subarray(o + 8, o + 8 + n)); if (r < 0) return { ret: r }; o += 8 + n; }
			return { ret: 0 }; }
		case OP.READ: { const n = u32(4), out = new Uint8Array(Math.min(n, this.dmax)), r = await this.readInto(u32(0), out.length, -1n, out, 0); return r < 0 ? { ret: r } : { ret: r, data: out.subarray(0, r) }; }
		case OP.PREAD: { const n = u32(4), out = new Uint8Array(n), r = await this.readInto(u32(0), n, v.getBigUint64(8, true), out, 0); return r < 0 ? { ret: r } : { ret: r, data: out.subarray(0, r) }; }
		case OP.PWRITE: return ret(this.writeAll(u32(0), b.subarray(16), v.getBigUint64(8, true)));
		case OP.OPENAT: {
			const of = u32(4), ff = u32(8), rw = u32(12), lk = u32(16);
			let fl = O.CLOEXEC | ((rw & 3) === 3 ? O.RDWR : rw & 2 ? O.WRONLY : 0);
			if (of & 1) fl |= O.CREAT; if (of & 2) fl |= O.DIRECTORY; if (of & 4) fl |= O.EXCL; if (of & 8) fl |= O.TRUNC;
			if (ff & 1) fl |= O.APPEND; if (ff & 4) fl |= O.NONBLOCK; if (ff & 16) fl |= O.SYNC; if (!(lk & 1)) fl |= O.NOFOLLOW;
			const p = this.path(P0, b.subarray(24)); if (p < 0) return { ret: p };
			let fd = await this.call(NR.openat, i32(0), p, fl, u32(20));
			if (fd < 0) return { ret: fd };
			if (fd < 5) { const nf = await this.call(NR.fcntl, fd, F_DUPFD_CLOEXEC, 5); await this.call(NR.close, fd); if (nf < 0) return { ret: nf }; fd = nf; }
			const st = await this.fstat(fd);
			if (typeof st === "number") return { ret: fd, data: new Uint8Array(64) };
			const sv = new DataView(st.buffer), size = Number(sv.getBigUint64(32, true));
			if ((sv.getUint32(16, true) & 0o170000) === 0o100000 && (rw & 3) === 1 && size <= WHOLE_MAX) { // small read-only file: send it whole
				const all = new Uint8Array(64 + size); all.set(st);
				if (await this.readInto(fd, size, 0n, all, 64) === size) return { ret: fd, data: all };
			}
			return { ret: fd, data: st }; }
		case OP.CLOSE: return ret(this.call(NR.close, u32(0)));
		case OP.SEEK: { const r = await this.t.sys(NR.lseek, u32(0), v.getBigInt64(8, true), u32(4)); if (r < 0n) return { ret: Number(r) }; const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, r, true); return { ret: 0, data: o }; }
		case OP.FSTAT: { const st = await this.fstat(u32(0)); return typeof st === "number" ? { ret: st } : { ret: 0, data: st }; }
		case OP.FSTATAT: { const p = this.path(P0, b.subarray(8)); if (p < 0) return { ret: p };
			const r = await this.call(NR.newfstatat, i32(0), p, this.ua(S), u32(4) & 1 ? 0 : AT_SYMLINK_NOFOLLOW); return r < 0 ? { ret: r } : { ret: 0, data: this.statOut() }; }
		case OP.GETDENTS: { // whole directory: repeated [u64 ino][u8 type][u8 pad][u16 namelen][name]
			const fd = u32(0), s = await this.t.sys(NR.lseek, fd, 0, 0); if (s < 0n) return { ret: Number(s) };
			const parts: Uint8Array[] = []; let n = 0;
			for (;;) { const r = await this.call(NR.getdents64, fd, this.ua(D), this.dmax); if (r < 0) return { ret: r }; if (r === 0) break;
				const raw = this.bytes(D, r), rv = new DataView(raw.buffer);
				for (let o = 0; o < r;) { const reclen = rv.getUint16(o + 16, true); let e = o + 19; while (raw[e]) e++;
					const nl = e - (o + 19), ent = new Uint8Array(12 + nl); ent.set(raw.subarray(o, o + 8)); ent[8] = raw[o + 18]!; ent[10] = nl & 255; ent[11] = nl >> 8; ent.set(raw.subarray(o + 19, e), 12);
					parts.push(ent); n += ent.length; o += reclen; } }
			const all = new Uint8Array(n); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
			return { ret: 0, data: all }; }
		case OP.MKDIRAT: return ret(this.call(NR.mkdirat, i32(0), this.path(P0, b.subarray(8)), u32(4)));
		case OP.UNLINKAT: return ret(this.call(NR.unlinkat, i32(0), this.path(P0, b.subarray(8)), u32(4) ? AT_REMOVEDIR : 0));
		case OP.RENAMEAT: { const [x, y] = two(8); return ret(this.call(NR.renameat, i32(0), x, i32(4), y)); }
		case OP.GETFL: { const r = await this.call(NR.fcntl, u32(0), F_GETFL); if (r < 0) return { ret: r }; const st = await this.fstat(u32(0)); return typeof st === "number" ? { ret: st } : { ret: r, data: st }; }
		case OP.READLINKAT: { const r = await this.call(NR.readlinkat, i32(0), this.path(P0, b.subarray(4)), this.ua(D), 4096); return r < 0 ? { ret: r } : { ret: r, data: this.bytes(D, r) }; }
		case OP.FTRUNCATE: return ret(this.call(NR.ftruncate, u32(0), v.getBigUint64(8, true)));
		case OP.FSYNC: return ret(this.call(NR.fsync, u32(0)));
		case OP.BATCH: { // repeated [u32 len][u32 op][body]; the reply is repeated [i32 ret][u32 plen][payload]
			const rs: Reply[] = []; let n = 0;
			for (let o = 0; o + 8 <= b.length;) { const l = u32(o), r = await this.one(u32(o + 4), b.subarray(o + 8, o + 8 + l)); rs.push(r); n += 8 + (r.data?.length ?? 0); o += 8 + l; }
			const all = new Uint8Array(n), av = new DataView(all.buffer); let o = 0;
			for (const r of rs) { av.setInt32(o, r.ret, true); av.setUint32(o + 4, r.data?.length ?? 0, true); if (r.data) all.set(r.data, o + 8); o += 8 + (r.data?.length ?? 0); }
			return { ret: 0, data: all }; }
		case OP.CHMOD: return ret(b[8] ? this.call(NR.fchmodat, AT_FDCWD, this.path(P0, b.subarray(8)), u32(4)) : this.call(NR.fchmod, u32(0), u32(4)));
		case OP.UTIMENS: { // [dirfd][lookup][fst flags wasi: 1 atim 2 atim now 4 mtim 8 mtim now][pad][u64 atim ns][u64 mtim ns] path; empty path: the fd
			const fl = u32(8), ts = new Uint8Array(32), tv = new DataView(ts.buffer);
			const tspec = (o: number, ns: bigint, set: number, now: number) => { tv.setBigInt64(o, ns / 1000000000n, true); tv.setBigInt64(o + 8, fl & now ? 0x3fffffffn : fl & set ? ns % 1000000000n : 0x3ffffffen, true); };
			tspec(0, v.getBigUint64(16, true), 1, 2); tspec(16, v.getBigUint64(24, true), 4, 8);
			this.put(S, ts);
			return ret(b[32] ? this.call(NR.utimensat, i32(0), this.path(P0, b.subarray(32)), this.ua(S), u32(4) & 1 ? 0 : AT_SYMLINK_NOFOLLOW) : this.call(NR.utimensat, u32(0), 0, this.ua(S), 0)); }
		case OP.DUP: { const o = u32(0), n = i32(4);
			if (n < 0) return ret(this.call(NR.fcntl, o, F_DUPFD, 5));
			if (n === 3 || n === 4) return { ret: -EBADF };
			if (n === o) { const r = await this.call(NR.fcntl, o, F_GETFL); return { ret: r < 0 ? r : n }; }
			return ret(this.call(NR.dup3, o, n, 0)); }
		case OP.SYMLINKAT: { const [x, y] = two(4); return ret(this.call(NR.symlinkat, x, i32(0), y)); }
		case OP.LINKAT: { const [x, y] = two(12); return ret(this.call(NR.linkat, i32(0), x, i32(4), y, u32(8) & 1 ? AT_SYMLINK_FOLLOW : 0)); }
		case OP.UMASK: return ret(this.call(NR.umask, u32(0)));
		case OP.PING: return { ret: 0 };
		default: return { ret: -38 };
		}
	}
	/** One request frame [u32 len][u32 op][body] -> its reply [i32 ret][payload], as kwrun answers over vsock. */
	async frame(f: Uint8Array): Promise<Uint8Array> {
		const r = await this.one(new DataView(f.buffer, f.byteOffset, 8).getUint32(4, true), f.subarray(8));
		const out = new Uint8Array(4 + (r.data?.length ?? 0));
		new DataView(out.buffer).setInt32(0, r.ret, true);
		if (r.data) out.set(r.data, 4);
		return out;
	}
	/** execve(path, argv, envp): returns only if it failed. Strings and both pointer arrays go in the data area. */
	async execve(path: string, argv: string[], envp: string[]): Promise<number> {
		const strs = [...argv, ...envp].map((s) => enc.encode(s)), ptrs = (argv.length + envp.length + 2) * 8;
		const total = ptrs + strs.reduce((a, s) => a + s.length + 1, 0);
		if (total > this.dmax) return -E2BIG;
		const b = new Uint8Array(total), v = new DataView(b.buffer); let so = ptrs, po = 0;
		strs.forEach((s, i) => { if (i === argv.length) po += 8; v.setBigUint64(po, BigInt(this.ua(D + so)), true); po += 8; b.set(s, so); so += s.length + 1; });
		this.put(D, b);
		return this.call(NR.execve, this.path(P0, enc.encode(path)), this.ua(D), this.ua(D + (argv.length + 1) * 8));
	}
}

const linux = new WeakMap<WebAssembly.Module, boolean>();
/** A module built with tools/kwlibc: its one import is the kernel's syscall. */
function isLinux(m: WebAssembly.Module): boolean {
	let v = linux.get(m);
	if (v === undefined) linux.set(m, v = WebAssembly.Module.imports(m).some((i) => i.module === "kw" && i.name === "syscall"));
	return v;
}

/** What a posix_spawn child does before and at its exec: read out of the parent's memory at the call. */
interface SpawnRole {
	path: string; search: string | null; argv: string[]; envp: string[];
	actions: { cmd: number; fd: number; srcfd: number; oflag: number; mode: number; path: string }[];
	flags: number; pgrp: number; def: Uint8Array; mask: Uint8Array;
	/** The write end of the close-on-exec pipe that carries the child's errno to the parent. */
	w: number;
}

/**
 * posix_spawn in the parent: read the request (struct kw_spawn) and what it points to, fork the task with clone,
 * and wait on a close-on-exec pipe for the child's exec (EOF) or its errno. The child is a new task of the
 * kernel with a copy of this task's mm (the launcher's ELF image, small); it runs spawnChild(), not this program.
 */
async function spawnParent(task: LinuxTask, host: LinuxHost, um: () => Uint8Array, p: number): Promise<bigint> {
	let u8 = um(), v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const ptr = (o: number) => Number(v.getBigUint64(o, true)), i32 = (o: number) => v.getInt32(o, true);
	const cstr = (a: number) => { let e = a; while (u8[e]) e++; return dec.decode(u8.subarray(a, e)); };
	const list = (a: number) => { const out: string[] = []; if (a) for (let x; (x = ptr(a)); a += 8) out.push(cstr(x)); return out; };
	const attr = ptr(p + 24), search = ptr(p + 48);
	const role: SpawnRole = { path: cstr(ptr(p + 8)), search: search ? cstr(search) : null, argv: list(ptr(p + 32)), envp: list(ptr(p + 40)), actions: [],
		flags: attr ? i32(attr) : 0, pgrp: attr ? i32(attr + 4) : 0, def: attr ? u8.slice(attr + 8, attr + 16) : new Uint8Array(8), mask: attr ? u8.slice(attr + 136, attr + 144) : new Uint8Array(8), w: -1 };
	let op = ptr(p + 16);
	if (op) { // struct fdop: next, prev, cmd, fd, srcfd, oflag, mode, path[]; the list is newest first
		while (ptr(op)) op = ptr(op);
		for (; op; op = ptr(op + 8)) role.actions.push({ cmd: i32(op + 16), fd: i32(op + 20), srcfd: i32(op + 24), oflag: i32(op + 28), mode: v.getUint32(op + 32, true), path: cstr(op + 36) });
	}
	const res = ptr(p);
	const sys = async (nr: number, ...a: (number | bigint)[]) => { for (;;) { const r = await task.sys(nr, ...a); if (r !== BigInt(-EINTR)) return r; } };
	const fresh = () => { u8 = um(); v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); };
	let r = await sys(NR.pipe2, p + 56, O.CLOEXEC);
	if (r < 0n) return r;
	fresh();
	const rfd = i32(p + 56), wfd = i32(p + 60);
	role.w = wfd;
	task.forkRole = role;
	const pid = await sys(NR.clone, 17 /* SIGCHLD */, 0, 0, 0, 0);
	if (pid >= 0n) host.noteChild(Number(pid), role);
	await sys(NR.close, wfd);
	if (pid < 0n) { await sys(NR.close, rfd); return pid; }
	r = await sys(NR.read, rfd, p + 64, 4);
	await sys(NR.close, rfd);
	fresh();
	if (r === 4n) { const err = i32(p + 64); await sys(NR.wait4, pid, 0, 0, 0); return BigInt(-err); }
	if (res) v.setInt32(res, Number(pid), true);
	nativeExecStats.spawns++;
	return 0n;
}

/** posix_spawn in the child: attributes, file actions, exec; a failure's errno goes to the parent and the exit code is 127. */
async function spawnChild(k: Sys, r: SpawnRole): Promise<number> {
	let w = r.w;
	const fail = async (e: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, -e, true); k.put(S, b); await k.call(NR.write, w, k.ua(S), 4); return 127; };
	let e: number;
	if (r.flags & 128 && (e = await k.call(NR.setsid)) < 0) return fail(e);
	if (r.flags & 2 && (e = await k.call(NR.setpgid, 0, r.pgrp)) < 0) return fail(e);
	if (r.flags & 4) { // POSIX_SPAWN_SETSIGDEF: SIG_DFL for the signals of the set
		k.put(S, new Uint8Array(32));
		for (let sig = 1; sig <= 64; sig++) if (r.def[(sig - 1) >> 3]! & (1 << ((sig - 1) & 7))) await k.call(NR.rt_sigaction, sig, k.ua(S), 0, 8);
	}
	if (r.flags & 8) { k.put(S, r.mask); await k.call(NR.rt_sigprocmask, 2 /* SIG_SETMASK */, k.ua(S), 0, 8); }
	for (const a of r.actions) {
		if (a.fd === w) { // the action wants the pipe's number: move the pipe
			const nw = await k.call(NR.fcntl, w, F_DUPFD_CLOEXEC, 0);
			if (nw < 0) return fail(nw);
			await k.call(NR.close, w); w = nw;
		}
		switch (a.cmd) {
		case 1: await k.call(NR.close, a.fd); break;
		case 2:
			if (a.srcfd === a.fd) { const f = await k.call(NR.fcntl, a.fd, F_GETFD); if (f < 0) return fail(f); if ((e = await k.call(NR.fcntl, a.fd, F_SETFD, f & ~1)) < 0) return fail(e); }
			else if ((e = await k.call(NR.dup3, a.srcfd, a.fd, 0)) < 0) return fail(e);
			break;
		case 3: {
			const fd = await k.call(NR.openat, AT_FDCWD, k.path(P0, enc.encode(a.path)), a.oflag, a.mode);
			if (fd < 0) return fail(fd);
			if (fd !== a.fd) { if ((e = await k.call(NR.dup3, fd, a.fd, 0)) < 0) return fail(e); await k.call(NR.close, fd); }
			break; }
		case 4: if ((e = await k.call(NR.chdir, k.path(P0, enc.encode(a.path)))) < 0) return fail(e); break;
		case 5: if ((e = await k.call(NR.fchdir, a.fd)) < 0) return fail(e); break;
		}
	}
	if (r.search !== null && !r.path.includes("/")) { // posix_spawnp: execvpe's search
		let seen = -ENOENT;
		for (const dir of r.search.split(":")) {
			e = await k.execve(`${dir || "."}/${r.path}`, r.argv, r.envp);
			if (e === -EACCES) seen = e;
			else if (e !== -ENOENT && e !== -ENOTDIR) return fail(e);
		}
		return fail(seen);
	}
	return fail(await k.execve(r.path, r.argv, r.envp));
}

/** What runLinux and posix_spawn use of the task: its syscalls, its user memory, its fork role, its release hook. */
export type LinuxTask = Pick<NativeTask, "sys" | "umem" | "onRelease" | "forkRole">;
/** What posix_spawn uses of the host. */
export type LinuxHost = Pick<NativeHost, "noteChild">;

/**
 * Thrown into a Linux program's suspended stack when the kernel drops its instance (exit_group, exit, a successful
 * execve, a fatal signal): the pending syscall rejects, the exception unwinds the wasm frames and _start_c's promise
 * rejects with it, so runLinux returns and nothing holds the Instance, its Memory or the JSPI stack any more.
 * `code`: exit_group's or exit's status; 0 for any other end (the kernel has the real status, and ignores this one).
 */
export class NativeExit extends Error {
	readonly code: number;
	constructor(code: number) { super(`native exit ${code}`); this.name = "NativeExit"; this.code = code; }
}
const NR_EXIT = 93, NR_EXIT_GROUP = 94;

/**
 * Run a Linux program (wasm64, kwlibc) as this task. Its memory becomes the task's user memory; argc, argv, envp
 * and auxv go at its __heap_base, as the kernel would put them on a stack, with the address after them in the auxv
 * entry AT_KW_BRK (0x6b77), where libc starts its heap; then _start_c(that address).
 * It ends by exit_group (or exec), whose syscall never returns: the kernel then releases the instance, and that
 * release rejects the pending syscall with NativeExit (task.onRelease), which settles this. A trap rejects.
 */
export async function runLinux(task: LinuxTask, host: LinuxHost, mod: WebAssembly.Module, argv: string[], environ: string[]): Promise<number> {
	// The pending syscall's reject: every syscall is wrapped so that a release, whichever syscall it comes in, can end the program.
	let abort: ((e: NativeExit) => void) | null = null, code = 0, released = false;
	// This run's record in wasmExecStats.runs (the /run reply): how it ended and its memory's size then.
	const rec: { argv0: string | undefined; native: true; abi: "linux"; memBytes: number; end: "running" | "exit" | "return" | "trap"; code: number; memEnd: number } =
		{ argv0: argv[0], native: true, abi: "linux", memBytes: 0, end: "running", code: 0, memEnd: 0 };
	let memory: WebAssembly.Memory | null = null;
	const settle = (p: Promise<bigint>): Promise<bigint> => new Promise<bigint>((res, rej) => {
		if (released) { rej(new NativeExit(code)); return; } // released inside the call itself
		abort = rej; p.then(res, rej);
	});
	task.onRelease = () => { released = true; const a = abort; abort = null; a?.(new NativeExit(code)); };
	const syscall = new WebAssembly.Suspending((n: bigint, a: bigint, b: bigint, c: bigint, d: bigint, e: bigint, f: bigint) => {
		if (released) return Promise.reject(new NativeExit(code));
		const nr = Number(n);
		if (nr === NR_EXIT_GROUP || nr === NR_EXIT) code = Number(a) & 255;
		return settle(nr === KW_SYS_SPAWN ? spawnParent(task, host, () => task.umem?.() ?? new Uint8Array(0), Number(a)) : task.sys(nr, a, b, c, d, e, f));
	});
	try {
		const inst = new WebAssembly.Instance(mod, { kw: { syscall: syscall as unknown as WebAssembly.ImportValue } });
		const mem = memory = inst.exports.memory as WebAssembly.Memory;
		const strs = [...argv, ...environ].map((x) => enc.encode(x));
		const words = 1 + argv.length + 1 + environ.length + 1 + 2 * 9, need = words * 8 + 16 + strs.reduce((a, x) => a + x.length + 1, 0);
		const base = (Number((inst.exports.__heap_base as WebAssembly.Global).value) + 15) & -16, brk = (base + need + 4095) & -4096;
		const pages = Math.ceil(Math.max(0, brk - mem.buffer.byteLength) / 65536);
		if (pages) try { (mem.grow as (n: unknown) => unknown)(BigInt(pages)); } catch (e) { if (!(e instanceof TypeError)) throw e; mem.grow(pages); } // a 64-bit memory takes a BigInt
		let u8 = new Uint8Array(mem.buffer);
		const v = new DataView(mem.buffer);
		let w = base, so = base + words * 8 + 16;
		const word = (x: number) => { v.setBigUint64(w, BigInt(x), true); w += 8; };
		const str = (x: Uint8Array) => { const at = so; u8.set(x, so); so += x.length + 1; return at; };
		word(argv.length);
		const arg0 = so;
		for (let i = 0; i < argv.length; i++) word(str(strs[i]!));
		word(0);
		for (let i = argv.length; i < strs.length; i++) word(str(strs[i]!));
		word(0);
		const rnd = base + words * 8;
		crypto.getRandomValues(u8.subarray(rnd, rnd + 16));
		// auxv: AT_PAGESZ, AT_RANDOM, AT_EXECFN, equal ids so that libc does not take the program for setuid, AT_KW_BRK.
		for (const [k, x] of [[6, 4096], [25, rnd], [31, arg0], [11, 0], [12, 0], [13, 0], [14, 0], [0x6b77, brk], [0, 0]] as const) { word(k); word(x); }
		task.umem = () => (u8.buffer === mem.buffer ? u8 : (u8 = new Uint8Array(mem.buffer)));
		nativeExecStats.execs++;
		nativeExecStats.linux++;
		wasmExecStats.conns++;
		rec.memBytes = base;
		wasmExecStats.runs.push(rec);
		if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
		await WebAssembly.promising(inst.exports._start_c as (p: bigint) => void)(BigInt(base));
		rec.end = "return";
		return 0; // _start_c returned: libc's exit did not
	} catch (e) {
		if (!(e instanceof NativeExit)) { rec.end = "trap"; throw e; }
		nativeExecStats.exits++;
		rec.end = "exit"; rec.code = e.code;
		return e.code;
	} finally {
		rec.memEnd = memory?.buffer.byteLength ?? 0;
		memory = null;
		// Nothing of this program outlives it: the kernel's copy hook, the release hook, the pending reject.
		task.umem = null;
		task.onRelease = undefined;
		abort = null;
	}
}

/** The launcher for kwrun's build-id. `tools`: the modules this Worker was bundled with, by sha256 (hex) of their bytes. */
export function kwrunNative(tools: Map<string, WebAssembly.Module>): NativeModule {
	// A wasm file's identity (device, inode, size, mtime, ctime) -> its module, or null: one read and hash per file version.
	const known = new Map<string, WebAssembly.Module | null>();
	const split = (b: Uint8Array) => { const s = dec.decode(b).split("\0"); if (s.at(-1) === "") s.pop(); return s; };
	return {
		name: "kwrun",
		buildIds: [KWRUN_BUILD_ID],
		direct: true,
		async main(task: NativeTask, host: NativeHost): Promise<number> {
			const k = new Sys(task), t0 = performance.now();
			if (task.parent) { // a fork of a native task: only posix_spawn makes one, and its child execs
				const role = host.takeRole(task) as SpawnRole | null;
				return role ? spawnChild(k, role) : 127;
			}
			const say = async (m: string) => { await k.writeAll(2, enc.encode(`kwrun: ${m}\n`)); };
			const cmd = await k.slurp("/proc/self/cmdline"), envb = await k.slurp("/proc/self/environ");
			if (typeof cmd === "number" || typeof envb === "number") { await say("cannot read /proc/self"); return 127; }
			const argv = split(cmd), environ = split(envb), prog = argv[1];
			if (!prog) { await say("usage: kwrun prog.wasm [args...]"); return 2; }
			const fd = await k.call(NR.openat, AT_FDCWD, k.path(P0, enc.encode(prog)), O.CLOEXEC);
			if (fd < 0) { await say(`${prog}: errno ${-fd}`); return 127; }
			const st = await k.fstat(fd);
			let mod: WebAssembly.Module | null = null;
			if (typeof st !== "number") {
				const sv = new DataView(st.buffer), key = [0, 8, 32, 48, 56].map((o) => sv.getBigUint64(o, true)).join(":"), size = Number(sv.getBigUint64(32, true));
				const hit = known.get(key);
				if (hit !== undefined) mod = hit;
				else if (tools.size && size <= 64 << 20) {
					const all = new Uint8Array(size);
					if (await k.readInto(fd, size, 0n, all, 0) === size) mod = tools.get(createHash("sha256").update(all).digest("hex")) ?? null;
					known.set(key, mod);
				}
			}
			await k.call(NR.close, fd);
			if (!mod) { // not bundled: the interpreted kwrun takes it from here
				nativeExecStats.fallbacks++;
				const r = await k.execve(`${argv[0]}-proxy`, argv, environ);
				await say(`${prog} is not bundled with this Worker, and ${argv[0]}-proxy: errno ${-r}`);
				return 126;
			}
			if (isLinux(mod)) return runLinux(task, host, mod, argv.slice(1), environ);
			// fds 3 and 4 are the WASI preopens "/" and "."; whatever was there is replaced, as kwrun does.
			for (const [want, p] of [[3, "/"], [4, "."]] as const) {
				const d = await k.call(NR.openat, AT_FDCWD, k.path(P0, enc.encode(p)), O.DIRECTORY | O.CLOEXEC);
				if (d < 0) { await say(`open ${p}: errno ${-d}`); return 127; }
				if (d !== want) { await k.call(NR.dup3, d, want, O.CLOEXEC); await k.call(NR.close, d); }
			}
			const res = await wasiRun(mod, { argv: argv.slice(1), environ, sys: (f: Uint8Array) => k.frame(f) }, zlib, createHash) as { code: number; ms: { total: number } };
			nativeExecStats.execs++;
			wasmExecStats.conns++;
			wasmExecStats.runs.push({ argv0: prog, native: true, ...res, hostMs: Math.round(performance.now() - t0) });
			if (wasmExecStats.runs.length > 20) wasmExecStats.runs.shift();
			return res.code;
		},
	};
}

/** Per-isolate counters. */
export const nativeExecStats = { execs: 0, linux: 0, spawns: 0, fallbacks: 0, exits: 0 };
