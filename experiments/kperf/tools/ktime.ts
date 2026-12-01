// SPDX-License-Identifier: MIT
// ktime.ts <log.kwtel.gz>: kernel vs user time from kwtel records (UP kernel): the CPU timeline from SWITCH records
// (who runs when; tid 0 is idle), and each syscall's and fault's [entry, entry + dur] intersected with the time its
// task was on the CPU (blocking syscalls sleep: that part is someone else's or idle). Env LAST_SEC=n: only the last n
// seconds of the log. Prints busy, kernel (syscalls, faults) and user shares, and the top syscalls by on-CPU time.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const b = gunzipSync(readFileSync(process.argv[2]!));
const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
type Seg = { t: number; tid: number };
const segs: Seg[] = [];
const kern: { tid: number; t0: number; t1: number; nr: number }[] = [];
let first = Infinity, last = 0;
for (let p = 0; p + 16 <= b.length;) {
	const type = dv.getUint16(p, true), len = dv.getUint16(p + 2, true), tid = dv.getUint32(p + 4, true);
	const ts = Number(dv.getBigUint64(p + 8, true));
	if (len === 0) { p = b.length; break; }
	if (len < 16) break;
	const q = p + 16;
	if (type !== 0) { first = Math.min(first, ts); last = Math.max(last, ts); }
	if (type === 2) segs.push({ t: ts, tid: dv.getUint32(q, true) });
	else if (type === 5) { const nr = dv.getUint32(q, true); const dur = Number(dv.getBigUint64(q + 16, true)); kern.push({ tid, t0: ts, t1: ts + dur, nr }); last = Math.max(last, ts + dur); }
	else if (type === 6) { const dur = Number(dv.getBigUint64(q + 8, true)); kern.push({ tid, t0: ts, t1: ts + dur, nr: -1 }); }
	p += len;
}
segs.sort((x, y) => x.t - y.t);
const lastSec = Number(process.env.LAST_SEC ?? 0);
const from = lastSec > 0 ? last - lastSec * 1e9 : first, to = last;
// on-CPU intervals per tid within [from, to]
const on = new Map<number, [number, number][]>();
let idle = 0;
for (let i = 0; i < segs.length; i++) {
	const a = Math.max(segs[i]!.t, from), z = Math.min(i + 1 < segs.length ? segs[i + 1]!.t : to, to);
	if (z <= a) continue;
	const tid = segs[i]!.tid;
	if (tid === 0) { idle += z - a; continue; }
	(on.get(tid) ?? on.set(tid, []).get(tid)!).push([a, z]);
}
const overlap = (iv: [number, number][] | undefined, a: number, z: number) => {
	if (!iv) return 0;
	let lo = 0, hi = iv.length - 1, k = iv.length;
	while (lo <= hi) { const m = (lo + hi) >> 1; if (iv[m]![1] > a) { k = m; hi = m - 1; } else lo = m + 1; }
	let s = 0;
	for (let i = k; i < iv.length && iv[i]![0] < z; i++) s += Math.max(0, Math.min(z, iv[i]![1]) - Math.max(a, iv[i]![0]));
	return s;
};
let sys = 0, flt = 0, nsys = 0, nflt = 0;
const bySys = new Map<number, [number, number]>();
// nested records (a fault inside a syscall) would count twice: faults inside a syscall of the same task are skipped
kern.sort((x, y) => x.t0 - y.t0);
const openSys = new Map<number, number>();
for (const k of kern) {
	if (k.t1 < from || k.t0 > to) continue;
	if (k.nr === -1 && (openSys.get(k.tid) ?? -1) > k.t0) continue;
	const o = overlap(on.get(k.tid), Math.max(k.t0, from), Math.min(k.t1, to));
	if (k.nr === -1) { flt += o; nflt++; } else { sys += o; nsys++; openSys.set(k.tid, k.t1); const e = bySys.get(k.nr) ?? [0, 0]; e[0] += o; e[1]++; bySys.set(k.nr, e); }
}
const wall = to - from, busy = wall - idle, kernel = sys + flt;
const pc = (x: number, d = busy) => `${(100 * x / d).toFixed(2)}%`;
console.log(`window ${(wall / 1e9).toFixed(1)} s, busy ${(busy / 1e9).toFixed(1)} s (${pc(busy, wall)} of wall), idle ${(idle / 1e9).toFixed(1)} s`);
console.log(`kernel ${(kernel / 1e9).toFixed(2)} s = ${pc(kernel)} of busy (syscalls ${pc(sys)} over ${nsys}, faults ${pc(flt)} over ${nflt}); user ${pc(busy - kernel)}`);
const names: Record<number, string> = { 63: "read", 64: "write", 113: "clock_gettime", 73: "ppoll", 22: "epoll_pwait", 98: "futex", 222: "mmap", 215: "munmap", 226: "mprotect", 56: "openat", 57: "close", 79: "newfstatat", 80: "fstat", 48: "faccessat", 62: "lseek", 67: "pread64", 68: "pwrite64", 203: "connect", 202: "accept", 242: "accept4", 206: "sendto", 207: "recvfrom", 211: "sendmsg", 212: "recvmsg", 220: "clone", 221: "execve", 260: "wait4", 93: "exit", 94: "exit_group", 214: "brk", 233: "madvise", 17: "getcwd", 29: "ioctl", 25: "fcntl", 278: "getrandom", 61: "getdents64", 78: "readlinkat", 172: "getpid", 178: "gettid", 134: "rt_sigaction", 135: "rt_sigprocmask", 139: "rt_sigreturn", 66: "writev", 65: "readv", 72: "pselect6", 23: "dup", 24: "dup3", 59: "pipe2", 82: "fsync", 83: "fdatasync", 115: "clock_nanosleep", 101: "nanosleep", 167: "prctl", 261: "prlimit64", 291: "statx", 35: "unlinkat", 34: "mkdirat", 38: "renameat", 276: "renameat2", 46: "ftruncate", 71: "sendfile", 21: "epoll_ctl", 19: "eventfd2", 20: "epoll_create1", 200: "bind", 201: "listen", 198: "socket", 209: "getsockopt", 208: "setsockopt", 204: "getsockname", 210: "shutdown", 124: "sched_yield", 232: "mincore", 216: "mremap", 117: "ptrace", 129: "kill", 131: "tgkill", 123: "sched_getaffinity" };
for (const [nr, [t, n]] of [...bySys].sort((x, y) => y[1][0] - x[1][0]).slice(0, 12))
	console.log(`  ${(names[nr] ?? `nr${nr}`).padEnd(16)} ${pc(t).padStart(7)} of busy, ${n} calls, ${(t / n / 1000).toFixed(2)} us on-CPU each`);
