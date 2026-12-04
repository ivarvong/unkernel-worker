// Old runLinux shape: exit_group's syscall never settles and nothing rejects it. Are the suspended stacks' Memories collected?
import v8 from "node:v8"; import vm from "node:vm";
v8.setFlagsFromString("--expose-gc"); const gc = vm.runInNewContext("gc");
const sec = (id, b) => [id, b.length, ...b], str = (s) => [s.length, ...new TextEncoder().encode(s)], i64 = (b) => [0x42, ...b];
const call7 = (nr, a0) => [...i64(nr), ...i64(a0), ...[0,0,0,0,0].flatMap(() => i64([0])), 0x10, 0, 0x1a];
const body = [0, ...call7([0xad, 0x01], [0]), ...call7([0xde, 0x00], [7]), 0x00, 0x0b];
const PAGES = Number(process.argv[2] ?? 16); // 16 pages: LEB 1 byte up to 127
const mod = new WebAssembly.Module(new Uint8Array([0,0x61,0x73,0x6d,1,0,0,0, ...sec(1,[2,0x60,7,0x7e,0x7e,0x7e,0x7e,0x7e,0x7e,0x7e,1,0x7e,0x60,1,0x7e,0]),
 ...sec(2,[1,...str("kw"),...str("syscall"),0,0]), ...sec(3,[1,1]), ...sec(5,[1,0x04,PAGES]), ...sec(6,[1,0x7e,0,0x42,0x80,0x08,0x0b]),
 ...sec(7,[3,...str("memory"),2,0,...str("__heap_base"),3,0,...str("_start_c"),0,1]), ...sec(10,[1,body.length,...body])]));
const refs = [];
for (let i = 0; i < 20; i++) {
  let pend = null; // what NativeTask keeps: #result = resolve of exit_group's promise (the task itself is dropped at release)
  const sc = new WebAssembly.Suspending((n) => Number(n) === 94 ? new Promise((r) => { pend = r; }) : Promise.resolve(0n));
  const inst = new WebAssembly.Instance(mod, { kw: { syscall: sc } });
  refs.push(new WeakRef(inst.exports.memory.buffer));
  WebAssembly.promising(inst.exports._start_c)(1024n); // never settles
  pend = null;
}
for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); gc(); }
console.log(JSON.stringify({ runs: 20, pages: PAGES, alive: refs.filter((r) => r.deref()).length, rssMB: Math.round(process.memoryUsage().rss / 1048576), external: process.memoryUsage().external }));
