// SPDX-License-Identifier: MIT
// leaf.ts <log.kwtel.gz> <syms.json> [path=nm.txt ...]: share of guest user instructions by leaf function
// (kprof samples are one per `period` user instructions, so sample share = instruction share).
// Symbols: an `nm -n` dump of a debug file for a path (musl-dbg: static functions too), else the syms.json
// tables the Worker read from the guest. Env: COMM=a,b (only these comms), TOP=n, JSON=out.json.
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { TelDecoder } from "../js/core/kwtel-report.ts";

const [log, symsPath, ...extra] = process.argv.slice(2);
const b = gunzipSync(readFileSync(log!));
const d = new TelDecoder(4_000_000, 400_000);
d.feedLog(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
type Tab = { loads: { off: number; size: number; vaddr: number }[]; a: number[]; n: string[]; s: number[] };
const tabs = new Map<string, Tab>();
const syms = JSON.parse(readFileSync(symsPath!, "utf8")) as Record<string, { loads: Tab["loads"]; addrs: number[]; names: string[]; sizes: number[] }>;
for (const [p, e] of Object.entries(syms)) {
	const idx = e.addrs.map((_, i) => i).sort((x, y) => e.addrs[x]! - e.addrs[y]!);
	tabs.set(p, { loads: e.loads, a: idx.map((i) => e.addrs[i]!), n: idx.map((i) => e.names[i]!), s: idx.map((i) => e.sizes[i]!) });
}
for (const x of extra) {
	const [p, f] = x.split("=");
	const rows = readFileSync(f!, "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 3 && /^[0-9a-f]+$/.test(r[0]!) && /[tTwWiI]/.test(r[1]!));
	rows.sort((u, v) => parseInt(u[0]!, 16) - parseInt(v[0]!, 16));
	const t = tabs.get(p!);
	tabs.set(p!, { loads: t?.loads ?? [{ off: 0, size: 1 << 30, vaddr: 0 }], a: rows.map((r) => parseInt(r[0]!, 16)), n: rows.map((r) => r[2]!), s: rows.map(() => 0) });
}
function name(file: number, off: number): string {
	if (file < 0) return "[anon]";
	const p = d.files[file]!;
	const base = p.split("/").pop()!;
	const t = tabs.get(p);
	if (!t) return `${base}+?`;
	const seg = t.loads.find((l) => off >= l.off && off < l.off + l.size);
	const va = seg ? off - seg.off + seg.vaddr : off;
	let lo = 0, hi = t.a.length - 1, k = -1;
	while (lo <= hi) { const m = (lo + hi) >> 1; if (t.a[m]! <= va) { k = m; lo = m + 1; } else hi = m - 1; }
	if (k < 0) return `${base}+0x${va.toString(16)}`;
	const sz = t.s[k]!;
	if (sz > 0 && va >= t.a[k]! + sz) return `${base}:${t.n[k]}+out`;
	return `${base}:${t.n[k]}`;
}
const comms = process.env.COMM ? new Set(process.env.COMM.split(",")) : undefined;
const by = new Map<string, number>();
let total = 0;
const lastSec = Number(process.env.LAST_SEC ?? 0);
const fromTs = lastSec > 0 ? d.lastTs - lastSec * 1e9 : -Infinity;
for (const s of d.samples()) {
	if (s.ts < fromTs) continue;
	const comm = d.comms.get(s.tid) ?? d.procComm.get(s.tgid) ?? "?";
	if (comms && !comms.has(comm)) continue;
	const st = d.stacks[s.stack];
	if (!st) continue;
	const k = name(st[0]!, st[1]!);
	by.set(k, (by.get(k) ?? 0) + 1);
	total++;
}
const cats: [string, RegExp][] = [
	["libc-string", /:(memcpy|memmove|memset|memcmp|bcmp|strlen|strnlen|strchr|strrchr|strchrnul|strcmp|strncmp|strcasecmp|strncasecmp|strcpy|stpcpy|strncpy|stpncpy|memchr|memrchr|memmem|strstr|strspn|strcspn|wmemcpy|wmemset|wcslen)(\+out)?$/],
	["malloc", /ld-musl.*:(malloc|free|realloc|calloc|__libc_malloc_impl|__libc_free|alloc_slot|get_meta|enframe|alloc_group|try_avail|__malloc_alloc_meta|aligned_alloc|posix_memalign|malloc_usable_size|__libc_calloc|__libc_realloc|nontrivial_free|alloc_meta|queue|dequeue|activate_group|step_seq|record_seq|free_group|okay_to_free|get_stride|set_size|size_to_class|__malloc_donate|__libc_malloc|mal0_clear)(\+out)?$/],
	["zlib", /^libz\.so|:(inflate|deflate|adler32|crc32|longest_match|fill_window|inflate_fast|compress_block|send_tree|build_tree|pqdownheap|deflate_slow|deflate_fast|deflate_stored|updatewindow|inflate_table|zcalloc|zcfree)\w*/],
	["hashing", /hash|Hash|sha1|sha256|sha512|SHA1|SHA256|SHA512|md5|MD5|crc32c?|adler|xxh|XXH|murmur|Murmur|siphash|SipHash|blake|BLAKE/],
	["outline-atomics", /:__aarch64_(cas|swp|ldadd|ldset|ldclr|ldeor)/],
	["ld.so", /ld-musl.*:(do_relocs|find_sym|lookup|reloc_all|load_library|decode_dyn|gnu_hash|sysv_hash|__dls\w*|map_library|do_init_fini|__tls_get_addr|dl_\w+|_dlstart\w*)/],
];
const catTot = new Map<string, number>();
const catSyms = new Map<string, [string, number][]>();
for (const [k, n] of by) {
	for (const [c, re] of cats) if (re.test(k)) {
		catTot.set(c, (catTot.get(c) ?? 0) + n);
		(catSyms.get(c) ?? catSyms.set(c, []).get(c)!).push([k, n]);
		break;
	}
}
const pct = (n: number) => `${(100 * n / total).toFixed(2)}%`;
console.log(`samples ${total} (period ${d.period}, = ${(total * d.period / 1e9).toFixed(2)} G insns)${comms ? ` comm ${[...comms]}` : ""}`);
for (const [c] of cats) {
	const t = catTot.get(c) ?? 0;
	console.log(`${c.padEnd(16)} ${pct(t).padStart(7)}  ${(catSyms.get(c) ?? []).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, n]) => `${k.replace(/^.*?:/, "")} ${pct(n)}`).join(", ")}`);
}
const top = Number(process.env.TOP ?? 25);
console.log(`top ${top} leaves:`);
for (const [k, n] of [...by].sort((x, y) => y[1] - x[1]).slice(0, top)) console.log(`  ${pct(n).padStart(7)} ${k.slice(0, 140)}`);
if (process.env.JSON) writeFileSync(process.env.JSON, JSON.stringify({ total, period: d.period, cats: Object.fromEntries(catTot), catSyms: Object.fromEntries(catSyms), top: [...by].sort((x, y) => y[1] - x[1]).slice(0, 200) }));
