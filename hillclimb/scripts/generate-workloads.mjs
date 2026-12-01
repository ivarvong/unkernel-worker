// Generate deterministic CI-shaped fixtures under hillclimb/workloads/.
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { WORKLOADS, writeJson } from "./lib.mjs";

function prng(seed) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

function bytes(n, seed) {
	const r = prng(seed);
	const b = Buffer.alloc(n);
	for (let i = 0; i < n; i++) b[i] = (r() * 256) & 255;
	return b;
}

function writeTree(root, totalBytes) {
	if (existsSync(root)) rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	let left = totalBytes, i = 0, nFiles = 0;
	while (left > 0) {
		const dir = join(root, `d${i % 8}`);
		mkdirSync(dir, { recursive: true });
		const n = Math.min(left, 32 * 1024 + (i * 997) % 24_000);
		const path = join(dir, i % 3 === 0 ? `blob${i}.bin` : `file${i}.txt`);
		if (i % 3 === 0) writeFileSync(path, bytes(n, 1000 + i));
		else {
			const r = prng(2000 + i);
			const parts = [];
			let sz = 0;
			while (sz < n) {
				const word = `user=${Math.floor(r() * 500)} status=${r() < 0.1 ? "ERR" : "OK"} path=/api/v${1 + (i % 3)}/item/${Math.floor(r() * 10000)} t=${Math.floor(r() * 1e9)}\n`;
				parts.push(word);
				sz += word.length;
			}
			writeFileSync(path, parts.join(""));
		}
		nFiles++;
		left -= n;
		i++;
	}
	return nFiles;
}

const hello = `#include <stdio.h>\nint main(void) { puts("hello-hillclimb"); return 0; }\n`;

function multifile(nFiles) {
	const files = {};
	const decls = [];
	const calls = [];
	for (let i = 0; i < nFiles; i++) {
		const name = `mod${String(i).padStart(2, "0")}`;
		decls.push(`int ${name}_sum(const int *a, int n);`);
		calls.push(`  t += ${name}_sum(a, N);`);
		files[`${name}.c`] = `#include "mods.h"\nint ${name}_sum(const int *a, int n) {\n  int s = 0;\n  for (int i = 0; i < n; i++) s += a[i] ^ ${i + 3};\n  for (int k = 0; k < 64; k++) s = (s * 1664525 + ${1013904223 + i}) + a[k % n];\n  return s;\n}\n`;
	}
	files["mods.h"] = decls.join("\n") + "\n";
	files["main.c"] = `#include <stdio.h>\n#include "mods.h"\n#define N 4096\nint main(void) {\n  int a[N], t = 0;\n  for (int i = 0; i < N; i++) a[i] = i * 3 + 1;\n${calls.join("\n")}\n  printf("%d\\n", t);\n  return 0;\n}\n`;
	return files;
}

const awkProg = `BEGIN { FS = "[ =]" }\n$4 == "ERR" { err++ }\n{ path[$8]++; n++ }\nEND {\n  print "lines", n, "err", err+0\n  for (p in path) print path[p], p\n}\n`;
const sedProg = `s/status=ERR/status=FAILED/g\ns|/api/v1/|/svc/|g\n`;

function jsonPayload(bytes, seed) {
	const r = prng(seed);
	const items = [];
	// estimate ~40 bytes per item; generate a bit over, then trim by dropping items
	const n = Math.max(1, Math.ceil(bytes / 40));
	for (let i = 0; i < n; i++) items.push({ id: i, ok: r() >= 0.1, n: Math.floor(r() * 10000), k: `k${Math.floor(r() * 200)}` });
	let s = JSON.stringify({ items });
	if (s.length > bytes) {
		const over = s.length - bytes;
		const drop = Math.min(items.length - 1, Math.ceil(over / 40) + 2);
		items.splice(items.length - drop, drop);
		s = JSON.stringify({ items });
	}
	return s;
}

function walk(d, acc = []) {
	for (const n of readdirSync(d)) {
		const p = join(d, n);
		if (statSync(p).isDirectory()) walk(p, acc);
		else acc.push(p);
	}
	return acc;
}

mkdirSync(WORKLOADS, { recursive: true });
writeFileSync(join(WORKLOADS, "hello.c"), hello);
const mfDir = join(WORKLOADS, "multifile");
if (existsSync(mfDir)) rmSync(mfDir, { recursive: true, force: true });
mkdirSync(mfDir, { recursive: true });
for (const [n, c] of Object.entries(multifile(12))) writeFileSync(join(mfDir, n), c);

const treeBytes = 4 * 1024 * 1024;
const nTree = writeTree(join(WORKLOADS, "tree"), treeBytes);

const r = prng(42);
const parts = [];
let logSz = 0;
const targetLog = 2 * 1024 * 1024;
while (logSz < targetLog) {
	const line = `2026-11-29T20:00:00Z user=${Math.floor(r() * 500)} status=${r() < 0.08 ? "ERR" : "OK"} path=/api/v${1 + Math.floor(r() * 3)}/item/${Math.floor(r() * 10000)} t=${Math.floor(r() * 1e9)}\n`;
	parts.push(line);
	logSz += line.length;
}
writeFileSync(join(WORKLOADS, "access.log"), parts.join(""));
writeFileSync(join(WORKLOADS, "count.awk"), awkProg);
writeFileSync(join(WORKLOADS, "fix.sed"), sedProg);

for (const [name, size] of [["1kb", 1000], ["100kb", 100_000], ["1mb", 1_000_000]]) {
	writeFileSync(join(WORKLOADS, `payload-${name}.json`), jsonPayload(size, size));
}

const files = walk(WORKLOADS).filter((p) => !p.endsWith("manifest.json"));
const manifest = {
	generatedAt: new Date().toISOString(),
	files: Object.fromEntries(files.map((p) => [p.slice(WORKLOADS.length + 1), {
		bytes: statSync(p).size,
		sha256: createHash("sha256").update(readFileSync(p)).digest("hex"),
	}])),
	treeFiles: nTree,
	treeBytes,
};
writeJson(join(WORKLOADS, "manifest.json"), manifest);
console.log(`wrote ${files.length} files under ${WORKLOADS}; tree=${nTree} files ~${treeBytes} B`);
