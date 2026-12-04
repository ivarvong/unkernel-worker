// SPDX-License-Identifier: MIT
// Warm images: a disk golden (golden.ts) plus the web kernel's RAM snapshot (index.ts redissnap rows), taken
// while the guest is parked, stored in R2 so that a NEW vm can start from it (restore instead of boot).
import { stampCmd } from "./trace.ts";
import { r2put } from "./golden.ts";
//
// Layout in the GOLDEN bucket:
//   warm/<name>/manifest.json     WarmManifest (below)
//   warm/sha256/<hex>             one snapshot part (at most 1 MiB, the redissnap row size), content addressed
//   golden/warm-<name>/...        the disk golden (golden.ts exportGolden), at the snapshot's write generation
// A clone checks the manifest against this Worker (snapshot format, kernel build, guest RAM), lays the disk
// golden under its own disk (lazy overlay, diskPrepare), then copies the parts into its own redissnap rows one at
// a time, each checked against its sha256: the isolate holds one part (1 MiB), never a second copy of the memory.

/** The kernel bundle this Worker is built with: src/unkernel.wasm's sha256 (fetch-kernel.sh KERNEL_SHA). */
export const KERNEL_SHA = "b20ac66639fb4dca6e256b7a844a45180189dfd64e3583cf186c70278c03a74a";
/** hygieneScript's seed: 16 bytes for the machine-id, 64 for the kernel's pool. */
export const HYGIENE_SEED_BYTES = 80;
/** This file's manifest format; a clone refuses another. */
export const WARM_FORMAT = 1;

export interface WarmPart { sha256: string; bytes: number }
export interface WarmManifest {
	format: typeof WARM_FORMAT;
	name: string;
	/** src/unkernel.wasm's sha256 when the image was made, and the kernel's own build string (linux_banner). */
	kernelSha: string;
	fingerprint: string;
	/** The encoded snapshot's version (snapshot.ts KernelSnapshot.version). */
	snapshotVersion: number;
	/** Guest RAM: the snapshot's memory size in bytes, and the MiB the web kernel runs with. */
	memoryBytes: number;
	memoryMiB: number;
	/** The disk golden (golden.ts) and the data disk's identity and write generation sealed in the snapshot. */
	disk: { golden: string; version: string; identity: string; gen: string };
	/** The encoded snapshot (header, device state, memory chunks), in order. */
	parts: WarmPart[];
	bytes: number;
	/** The vm it was made from (for the record; a clone's ledger and identity are its own). */
	from: string;
	at: string;
	createMs: number;
}

export type WarmCheck = { ok: true } | { ok: false; error: string };

export const warmManifestKey = (name: string): string => `warm/${name}/manifest.json`;
export const warmPartKey = (sha: string): string => `warm/sha256/${sha}`;
export const warmGoldenName = (name: string): string => `warm-${name}`;
/** The golden chunks a clone's first prompts read (POST /warm/<name>/hot), copied into each new clone's rows at clone time. */
export const warmHotKey = (name: string): string => `warm/${name}/hot.json`;
/** kib: the chunk size the list was recorded at (lists without it were recorded at 1024). */
export interface WarmHot { version: string; kib?: number; chunks: number[]; from: string; at: string }

export async function sha256Hex(b: Uint8Array): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Whether this Worker can restore the image: same manifest format, kernel bundle and guest RAM. */
export function checkWarm(m: WarmManifest, here: { kernelSha: string; memoryMiB: number }): WarmCheck {
	if (m.format !== WARM_FORMAT) return { ok: false, error: `warm image ${m.name}: format ${m.format}, this Worker reads ${WARM_FORMAT}` };
	if (m.kernelSha !== here.kernelSha) return { ok: false, error: `warm image ${m.name}: made with kernel ${m.kernelSha.slice(0, 12)}, this Worker runs ${here.kernelSha.slice(0, 12)}; make the image again` };
	if (m.memoryMiB !== here.memoryMiB || m.memoryBytes !== here.memoryMiB * 1024 * 1024) return { ok: false, error: `warm image ${m.name}: guest RAM ${m.memoryMiB} MiB (${m.memoryBytes} bytes), this Worker's web kernel has ${here.memoryMiB} MiB` };
	return { ok: true };
}

/** Upload the parts (content addressed: a part already in R2 is not written again). */
export async function uploadParts(bucket: R2Bucket, parts: Iterable<Uint8Array>): Promise<{ parts: WarmPart[]; bytes: number; uploaded: number; reused: number }> {
	const out: WarmPart[] = [];
	let bytes = 0, uploaded = 0, reused = 0;
	for (const p of parts) {
		const sha = await sha256Hex(p);
		const key = warmPartKey(sha);
		if (await bucket.head(key)) reused++;
		else { await r2put(bucket, key, p, { sha256: sha }); uploaded++; }
		out.push({ sha256: sha, bytes: p.byteLength });
		bytes += p.byteLength;
	}
	return { parts: out, bytes, uploaded, reused };
}

/** Parts read ahead of the consumer (each part is a separate R2 GET; one at a time made a 91 MiB clone 13 s on prod). */
const PART_PREFETCH = 8;

/** Read the parts in order, each checked against its sha256, with up to PART_PREFETCH GETs in flight. */
export async function* readParts(bucket: R2Bucket, m: WarmManifest, onPart: ((i: number, a: { getMs: number; bodyMs: number; bytes: number; key: string }) => void) | null = null, delayMs = 0): AsyncGenerator<Uint8Array> {
	const fetchPart = async (i: number): Promise<Uint8Array> => {
		const p = m.parts[i]!, t0 = Date.now();
		// delayMs (E2E_HOOKS only, trace stage): an artificial wait in part 1's read, to check it lands in that part's span.
		if (delayMs > 0 && i === 1) await new Promise((r) => setTimeout(r, delayMs));
		const o = await bucket.get(warmPartKey(p.sha256));
		if (!o) throw new Error(`warm image ${m.name}: part ${i} (${p.sha256.slice(0, 12)}) is missing`);
		const t1 = Date.now();
		const b = new Uint8Array(await o.arrayBuffer());
		onPart?.(i, { getMs: t1 - t0, bodyMs: Date.now() - t1, bytes: b.byteLength, key: p.sha256.slice(0, 12) });
		if (b.byteLength !== p.bytes || (await sha256Hex(b)) !== p.sha256) throw new Error(`warm image ${m.name}: part ${i} does not match its sha256`);
		return b;
	};
	const ahead = new Map<number, Promise<Uint8Array>>();
	try {
		for (let i = 0; i < m.parts.length; i++) {
			for (let k = i; k < Math.min(m.parts.length, i + PART_PREFETCH); k++) if (!ahead.has(k)) { const pr = fetchPart(k); pr.catch(() => {}); ahead.set(k, pr); }
			const b = await ahead.get(i)!;
			ahead.delete(i);
			yield b;
		}
	} finally { ahead.clear(); }
}

export async function warmManifest(bucket: R2Bucket, name: string): Promise<WarmManifest | null> {
	const o = await bucket.get(warmManifestKey(name));
	return o ? await o.json<WarmManifest>() : null;
}

/**
 * The guest's per-clone hygiene after a restore (run as root, before anything else): mix host randomness into the
 * kernel's pool (a shell write; the kernel itself reseeds its CRNG on restore, vmfork: clones differ without this,
 * measured), then a fresh machine-id and hostname. No python3: forcing RNDRESEEDCRNG through it cost 1.7 s of guest
 * time per clone (median, n=5, production trace) for what the kernel already does.
 */
export function hygieneScript(seed: Uint8Array, hostname: string, reseed: boolean, opts: { stamp: boolean; sleepS: number } = { stamp: false, sleepS: 0 }): string {
	// The machine-id (world-readable) takes the first 16 bytes; only the rest go into the pool.
	let bin = "";
	for (const b of seed.subarray(16)) bin += String.fromCharCode(b);
	const b64 = btoa(bin);
	const mid = Array.from(seed.subarray(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
	const lines = [
		reseed ? `printf %s ${b64} | base64 -d > /dev/urandom; echo reseed=mix` : "echo reseed=off",
		`printf '%s\\n' ${mid} > /etc/machine-id`,
		`hostname ${hostname} 2>/dev/null; printf '%s\\n' ${hostname} > /etc/hostname`,
		`echo machine_id=$(cat /etc/machine-id) hostname=$(hostname)`,
	];
	const cmds: [string, string][] = [["urandom", lines[0]!], ["machineId", lines[1]!], ["hostname", lines[2]!], ["report", lines[3]!]];
	if (opts.sleepS > 0) cmds.unshift(["injectedSleep", `sleep ${opts.sleepS}`]);
	// Traced: a guest-clock stamp (stampCmd) before the first command and after each one.
	return opts.stamp ? [stampCmd("begin"), ...cmds.flatMap(([n, c]) => [c, stampCmd(n)])].join("\n") : cmds.map(([, c]) => c).join("\n");
}
