// Pack AOT block bodies into one module with an in-module successor
// dispatcher: enter() call_indirects the first block, then looks up the
// written npc in a baked PC table and transfers without returning to the
// kernel, until a successor miss, irq, jl budget miss, exception/handback,
// or an already-stopping exit. Registers still spill at each block
// (per-function prologue/epilogue); a later mega-function could keep them
// in locals. The module imports env.memory only (no data section, so the
// PC map is code: a binary search over i64.const keys).
export function uleb(n) {
	const out = [];
	n = Number(n) >>> 0;
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return Uint8Array.from(out);
}

export function sleb(v) {
	let n = BigInt(v);
	const out = [];
	for (;;) {
		let byte = Number(n & 0x7fn);
		n >>= 7n;
		const sign = (byte & 0x40) !== 0;
		if ((n === 0n && !sign) || (n === -1n && sign)) {
			out.push(byte);
			break;
		}
		out.push(byte | 0x80);
	}
	return Uint8Array.from(out);
}

export function concat(...parts) {
	const n = parts.reduce((s, p) => s + p.length, 0);
	const u = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { u.set(p, o); o += p.length; }
	return u;
}

function section(id, body) {
	return concat(Uint8Array.of(id), uleb(body.length), body);
}
function name(s) {
	const b = new TextEncoder().encode(s);
	return concat(uleb(b.length), b);
}

const I64 = {
	eqz: 0x50, eq: 0x51, ne: 0x52, lt_s: 0x53, lt_u: 0x54, gt_s: 0x55, gt_u: 0x56,
	le_s: 0x57, le_u: 0x58, ge_s: 0x59, ge_u: 0x5a,
	add: 0x7c, sub: 0x7d, mul: 0x7e, and: 0x83, or: 0x84,
	shl: 0x86, shr_s: 0x87, shr_u: 0x88,
};
const I32 = {
	eqz: 0x45, eq: 0x46, lt_s: 0x48, gt_s: 0x4a,
	add: 0x6a, sub: 0x6b, shr_u: 0x76,
};

const op = (o) => Uint8Array.of(o);
const i64c = (n) => concat(Uint8Array.of(0x42), sleb(n));
const i32c = (n) => concat(Uint8Array.of(0x41), sleb(n));
const get = (n) => concat(Uint8Array.of(0x20), uleb(n));
const set = (n) => concat(Uint8Array.of(0x21), uleb(n));
const gget = (n) => concat(Uint8Array.of(0x23), uleb(n));
const gset = (n) => concat(Uint8Array.of(0x24), uleb(n));
const call = (n) => concat(Uint8Array.of(0x10), uleb(n));
const blockv = () => Uint8Array.of(0x02, 0x40);
const loopv = () => Uint8Array.of(0x03, 0x40);
const ifv = () => Uint8Array.of(0x04, 0x40);
const el = () => Uint8Array.of(0x05);
const end = () => Uint8Array.of(0x0b);
const br = (n) => concat(Uint8Array.of(0x0c), uleb(n));
const retn = () => Uint8Array.of(0x0f);
const unreach = () => Uint8Array.of(0x00);
const wrap = () => Uint8Array.of(0xa7);
const i64_load = (align, off) => concat(Uint8Array.of(0x29), uleb(align), uleb(off));
const i32_load = (align, off) => concat(Uint8Array.of(0x28), uleb(align), uleb(off));
const i64_store = (align, off) => concat(Uint8Array.of(0x37), uleb(align), uleb(off));

// After computing mid in localMid, store values[mid] (i64) into localOut.
// values is an array of bigint or number. mid out of range stores defVal.
function brTableI64(localMid, localOut, values, defVal = -1n) {
	const N = values.length;
	// Open: $ret, $b0 .. $b{N-1}, $def  => N+2 blocks
	const parts = [blockv()]; // $ret
	for (let i = 0; i < N; i++) parts.push(blockv()); // $b0 .. $b{N-1}
	parts.push(blockv()); // $def
	parts.push(get(localMid));
	const targets = [];
	for (let i = 0; i < N; i++) targets.push(...uleb(N - i));
	parts.push(Uint8Array.of(0x0e), uleb(N), Uint8Array.from(targets), uleb(0));
	parts.push(end()); // $def
	// Now inside $b{N-1}; $ret is N levels out.
	parts.push(i64c(defVal), set(localOut), br(N));
	for (let i = N - 1; i >= 0; i--) {
		parts.push(end()); // $b{i}
		// After this end, $ret is i levels out. mid==0 falls through.
		if (i > 0) parts.push(i64c(values[i]), set(localOut), br(i));
		else parts.push(i64c(values[i]), set(localOut));
	}
	parts.push(end()); // $ret
	return concat(...parts);
}

function emitLookup(sorted) {
	// params: 0=pc  locals: 1=lo 2=hi 3=mid 4=key 5=out   all: pc i64, lo/hi/mid i32, key/out i64
	const Lpc = 0, Llo = 1, Lhi = 2, Lmid = 3, Lkey = 4, Lout = 5;
	const pcs = sorted.map((e) => BigInt(e.pc));
	const packs = sorted.map((e) => (BigInt(e.ninsn) << 16n) | BigInt(e.fn_id));
	const N = sorted.length;
	const body = concat(
		Uint8Array.of(0x02), // 2 local groups
		uleb(3), Uint8Array.of(0x7f), // 3 x i32
		uleb(2), Uint8Array.of(0x7e), // 2 x i64
		i32c(0), set(Llo),
		i32c(N - 1), set(Lhi),
		loopv(),
			get(Llo), get(Lhi), op(I32.gt_s),
			ifv(), i64c(-1n), retn(), end(),
			get(Llo), get(Lhi), op(I32.add), i32c(1), op(I32.shr_u), set(Lmid),
			brTableI64(Lmid, Lkey, pcs, -1n),
			get(Lkey), get(Lpc), op(I64.eq),
			ifv(),
				brTableI64(Lmid, Lout, packs, -1n),
				get(Lout), retn(),
			end(),
			get(Lkey), get(Lpc), op(I64.lt_u),
			ifv(),
				get(Lmid), i32c(1), op(I32.add), set(Llo),
			el(),
				get(Lmid), i32c(1), op(I32.sub), set(Lhi),
			end(),
			br(0),
		end(),
		unreach(),
		end(),
	);
	return body;
}

function emitNinsnOf(byId) {
	// param 0=id i64; local 1=mid i32 2=out i64
	const Lid = 0, Lmid = 1, Lout = 2;
	const values = byId.map((n) => BigInt(n));
	const body = concat(
		Uint8Array.of(0x02),
		uleb(1), Uint8Array.of(0x7f),
		uleb(1), Uint8Array.of(0x7e),
		get(Lid), wrap(), set(Lmid),
		brTableI64(Lmid, Lout, values, 0n),
		get(Lout),
		end(),
	);
	return body;
}

function emitLeave(L, kind) {
	// kind: "ret" = original ret; "side" = (jl<<8)|65; "stop" = (jl<<8)|66
	if (kind === "ret") return concat(get(L.ret), retn());
	const code = kind === "stop" ? 66 : 65;
	return concat(get(L.jl), i64c(8), op(I64.shl), i64c(code), op(I64.or), retn());
}

// If hops==0 and code was not a side exit we already refunded, return the
// original ret; otherwise return (jl<<8)|65 so the kernel does not refund
// against the first block.
function emitLeaveKernel(L) {
	return concat(
		get(L.hops), op(I64.eqz),
		ifv(),
			get(L.code), i64c(128), op(I64.ge_u),
			ifv(), ...[emitLeave(L, "side")],
			el(), ...[emitLeave(L, "ret")],
			end(),
		el(),
			...[emitLeave(L, "side")],
		end(),
	);
}

function emitEnter(N, lookupFn, ninsnFn) {
	// params: 0=id 1=x 2=cpu 3=irqp 4=jl
	const L = { id: 0, x: 1, cpu: 2, irqp: 3, jl: 4, ret: 5, code: 6, npc: 7, pack: 8, hops: 9, ninsn: 10 };
	const body = concat(
		Uint8Array.of(0x01), uleb(6), Uint8Array.of(0x7e), // 6 i64 locals
		i64c(0), set(L.hops),
		loopv(),
			get(L.x), get(L.cpu), get(L.irqp), get(L.jl), get(L.id), wrap(),
			Uint8Array.of(0x11, 0x00, 0x00), // call_indirect type0 table0
			set(L.ret),
			get(L.ret), i64c(8), op(I64.shr_u), set(L.jl),
			get(L.ret), i64c(0xff), op(I64.and), set(L.code),
			get(L.x), wrap(), i64_load(3, 256), set(L.npc),

			// handback (code < 64)
			get(L.code), i64c(64), op(I64.lt_u),
			ifv(),
				get(L.hops), op(I64.eqz),
				ifv(),
					...[emitLeave(L, "ret")],
				el(),
					// refund unexecuted tail: ninsn(id) - code; return stop
					get(L.jl), get(L.id), call(ninsnFn), get(L.code), op(I64.sub), op(I64.add), set(L.jl),
					...[emitLeave(L, "stop")],
				end(),
			end(),

			// already stopping
			get(L.code), i64c(66), op(I64.eq),
			ifv(), ...[emitLeave(L, "ret")], end(),

			// side exit: refund rest of this block into jl
			get(L.code), i64c(128), op(I64.ge_u),
			ifv(),
				get(L.jl),
				get(L.id), call(ninsnFn),
				get(L.code), i64c(127), op(I64.sub),
				op(I64.sub),
				op(I64.add),
				set(L.jl),
			end(),

			get(L.npc), call(lookupFn), set(L.pack),
			get(L.pack), i64c(0), op(I64.lt_s),
			ifv(), ...[emitLeaveKernel(L)], end(),

			// irq pending
			get(L.irqp), wrap(), i32_load(2, 0),
			ifv(), ...[emitLeaveKernel(L)], end(),

			get(L.pack), i64c(16), op(I64.shr_u), set(L.ninsn),
			get(L.jl), get(L.ninsn), op(I64.lt_u),
			ifv(), ...[emitLeaveKernel(L)], end(),

			get(L.jl), get(L.ninsn), op(I64.sub), set(L.jl),
			get(L.pack), i64c(0xffff), op(I64.and), set(L.id),
			get(L.hops), i64c(1), op(I64.add), set(L.hops),
			gget(0), i64c(1), op(I64.add), gset(0),
			br(0),
		end(),
		unreach(),
		end(),
	);
	return body;
}

/** Pack N type-0 bodies plus lookup, ninsnOf, and a chaining enter. */
export function pack(bodies, entries) {
	const N = bodies.length;
	if (N !== entries.length) throw new Error(`bodies ${N} vs entries ${entries.length}`);
	const byId = Array(N);
	for (const e of entries) {
		if (e.fn_id < 0 || e.fn_id >= N) throw new Error(`bad fn_id ${e.fn_id}`);
		if (byId[e.fn_id] != null) throw new Error(`dup fn_id ${e.fn_id}`);
		byId[e.fn_id] = Number(e.ninsn);
	}
	if (byId.some((x) => x == null)) throw new Error("missing fn_id in entries");
	const sorted = [...entries].map((e) => ({ pc: BigInt(e.pc), fn_id: e.fn_id, ninsn: Number(e.ninsn) }))
		.sort((a, b) => (a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : 0));
	for (let i = 1; i < sorted.length; i++) {
		if (sorted[i].pc === sorted[i - 1].pc) throw new Error(`duplicate pc ${sorted[i].pc}`);
	}

	const types = concat(
		uleb(3),
		Uint8Array.of(0x60, 0x04, 0x7e, 0x7e, 0x7e, 0x7e, 0x01, 0x7e), // 0: blocks
		Uint8Array.of(0x60, 0x05, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x01, 0x7e), // 1: enter
		Uint8Array.of(0x60, 0x01, 0x7e, 0x01, 0x7e), // 2: lookup / ninsnOf
	);
	const imports = concat(uleb(1), name("env"), name("memory"), Uint8Array.of(0x02, 0x00, 0x00));
	// funcs: N type0, lookup type2, ninsnOf type2, enter type1
	const funcs = concat(uleb(N + 3), new Uint8Array(N).fill(0), Uint8Array.of(2, 2, 1));
	const tables = concat(uleb(1), Uint8Array.of(0x70, 0x00), uleb(N));
	const globals = concat(uleb(1), Uint8Array.of(0x7e, 0x01, 0x42, 0x00, 0x0b));
	const lookupFn = N, ninsnFn = N + 1, enterFn = N + 2;
	const exports = concat(
		uleb(3),
		name("enter"), Uint8Array.of(0x00), uleb(enterFn),
		name("lookup"), Uint8Array.of(0x00), uleb(lookupFn),
		name("hops"), Uint8Array.of(0x03), uleb(0),
	);
	const elemFns = [];
	for (let i = 0; i < N; i++) elemFns.push(...uleb(i));
	const elems = concat(
		uleb(1),
		Uint8Array.of(0x00, 0x41, 0x00, 0x0b),
		uleb(N),
		Uint8Array.from(elemFns),
	);
	const lookup = emitLookup(sorted);
	const ninsnOf = emitNinsnOf(byId);
	const enter = emitEnter(N, lookupFn, ninsnFn);
	const codeParts = [uleb(N + 3)];
	for (const b of bodies) codeParts.push(uleb(b.length), b);
	codeParts.push(uleb(lookup.length), lookup);
	codeParts.push(uleb(ninsnOf.length), ninsnOf);
	codeParts.push(uleb(enter.length), enter);
	const code = concat(...codeParts);
	return concat(
		Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00),
		section(1, types),
		section(2, imports),
		section(3, funcs),
		section(4, tables),
		section(6, globals),
		section(7, exports),
		section(9, elems),
		section(10, code),
	);
}

function dummyBody(npc, code, ninsnUnused) {
	void ninsnUnused;
	// write npc at x+256, return (jl<<8)|code
	return concat(
		Uint8Array.of(0x00),
		get(0), wrap(), i64c(npc), i64_store(3, 256),
		get(3), i64c(8), op(I64.shl), i64c(code), op(I64.or),
		end(),
	);
}

/** Synthetic dispatcher tests (Node WebAssembly). Throws on failure. */
export async function selftest() {
	const entries = [
		{ fn_id: 0, pc: 0x1000n, ninsn: 10 },
		{ fn_id: 1, pc: 0x2000n, ninsn: 5 },
		{ fn_id: 2, pc: 0x3000n, ninsn: 7 },
	];
	// fn0 done -> 0x2000; fn1 done -> 0x3000; fn2 done -> 0x4000 (miss)
	const bodies = [
		dummyBody(0x2000n, 64, 10),
		dummyBody(0x3000n, 64, 5),
		dummyBody(0x4000n, 64, 7),
	];
	const packed = pack(bodies, entries);
	if (!WebAssembly.validate(packed)) throw new Error("selftest: packed does not validate");
	const mem = new WebAssembly.Memory({ initial: 1 });
	const inst0 = await WebAssembly.instantiate(packed, { env: { memory: mem } });
	const ex = inst0.instance.exports;
	const dv = new DataView(mem.buffer);
	const readPc = () => dv.getBigUint64(256, true);
	const writePc = (v) => dv.setBigUint64(256, v, true);

	for (const e of entries) {
		const got = ex.lookup(e.pc);
		const want = (BigInt(e.ninsn) << 16n) | BigInt(e.fn_id);
		if (got !== want) throw new Error(`lookup(${e.pc})=${got} want ${want}`);
	}
	if (ex.lookup(0x0n) !== -1n) throw new Error("lookup miss 0");
	if (ex.lookup(0x1800n) !== -1n) throw new Error("lookup miss mid");
	if (ex.lookup(0xffffn) !== -1n) throw new Error("lookup miss hi");

	const jl0 = 1000n;
	writePc(0n);
	ex.hops.value = 0n;
	dv.setUint32(8, 0, true);
	const ret2 = ex.enter(0n, 0n, 0n, 8n, jl0);
	const code = Number(ret2 & 0xffn);
	const jl = ret2 >> 8n;
	if (code !== 65) throw new Error(`chain code ${code} want 65`);
	// first block not charged in enter; charged 5+7
	if (jl !== 1000n - 5n - 7n) throw new Error(`chain jl ${jl} want ${1000n - 5n - 7n}`);
	if (readPc() !== 0x4000n) throw new Error(`chain pc ${readPc()}`);
	if (ex.hops.value !== 2n) throw new Error(`hops ${ex.hops.value} want 2`);

	// irq stops before chaining
	writePc(0n);
	ex.hops.value = 0n;
	dv.setUint32(8, 1, true);
	const reti = ex.enter(0n, 0n, 0n, 8n, jl0);
	// fn0 runs, npc=0x2000, lookup hits, irq set -> leave, no hop
	if ((reti & 0xffn) !== 64n && (reti & 0xffn) !== 65n) {
		// hops==0 and code==64 -> original ret, code 64
	}
	if (ex.hops.value !== 0n) throw new Error(`irq hops ${ex.hops.value}`);
	if (readPc() !== 0x2000n) throw new Error(`irq pc ${readPc()}`);
	if ((reti >> 8n) !== jl0) throw new Error(`irq jl ${reti >> 8n}`);

	// budget miss: jl=3 cannot afford fn1's 5
	dv.setUint32(8, 0, true);
	writePc(0n);
	ex.hops.value = 0n;
	const retb = ex.enter(0n, 0n, 0n, 8n, 3n);
	if (ex.hops.value !== 0n) throw new Error(`budget hops ${ex.hops.value}`);
	if (readPc() !== 0x2000n) throw new Error(`budget pc ${readPc()}`);
	if ((retb >> 8n) !== 3n) throw new Error(`budget jl ${retb >> 8n}`);

	// side exit of first then chain: fn0 side k=2, ninsn=10, refund 7, then chain
	const sideBodies = [
		dummyBody(0x2000n, 128 + 2, 10),
		dummyBody(0x3000n, 64, 5),
		dummyBody(0x4000n, 64, 7),
	];
	const packedS = pack(sideBodies, entries);
	if (!WebAssembly.validate(packedS)) throw new Error("side pack invalid");
	const memS = new WebAssembly.Memory({ initial: 1 });
	const instS = await WebAssembly.instantiate(packedS, { env: { memory: memS } });
	const dvS = new DataView(memS.buffer);
	dvS.setUint32(8, 0, true);
	const retS = instS.instance.exports.enter(0n, 0n, 0n, 8n, 1000n);
	const jlS = retS >> 8n;
	// refund 7 on first, charge 5+7
	if (jlS !== 1000n + 7n - 5n - 7n) throw new Error(`side jl ${jlS}`);
	if (instS.instance.exports.hops.value !== 2n) throw new Error(`side hops ${instS.instance.exports.hops.value}`);
	if (dvS.getBigUint64(256, true) !== 0x4000n) throw new Error("side pc");
	if ((retS & 0xffn) !== 65n) throw new Error(`side code ${retS & 0xffn}`);

	// handback after hop: fn1 returns code=3
	const hbBodies = [
		dummyBody(0x2000n, 64, 10),
		dummyBody(0x2222n, 3, 5),
		dummyBody(0x4000n, 64, 7),
	];
	const packedH = pack(hbBodies, entries);
	const memH = new WebAssembly.Memory({ initial: 1 });
	const instH = await WebAssembly.instantiate(packedH, { env: { memory: memH } });
	const dvH = new DataView(memH.buffer);
	dvH.setUint32(8, 0, true);
	const retH = instH.instance.exports.enter(0n, 0n, 0n, 8n, 1000n);
	// hop to fn1 (charge 5), handback code=3, refund 5-3=2, return stop 66, pc=0x2222
	if ((retH & 0xffn) !== 66n) throw new Error(`hb code ${retH & 0xffn}`);
	if ((retH >> 8n) !== 1000n - 5n + 2n) throw new Error(`hb jl ${retH >> 8n}`);
	if (dvH.getBigUint64(256, true) !== 0x2222n) throw new Error("hb pc");
	if (instH.instance.exports.hops.value !== 1n) throw new Error(`hb hops ${instH.instance.exports.hops.value}`);

	return { ok: true, packed_selftest_bytes: packed.length };
}
