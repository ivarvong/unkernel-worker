// SPDX-License-Identifier: MIT
// Warm images: a disk golden (golden.ts) plus the web kernel's RAM snapshot (index.ts redissnap rows), taken
// while the guest is parked, stored in R2 so that a NEW vm can start from it (restore instead of boot).
import { stampCmd } from "./trace.ts";
//
// Layout in the GOLDEN bucket:
//   warm/<name>/manifest.json     WarmManifest (below)
//   warm/sha256/<hex>             one snapshot part (at most 1 MiB, the redissnap row size), content addressed
//   golden/warm-<name>/...        the disk golden (golden.ts exportGolden), at the snapshot's write generation
// A clone checks the manifest against this Worker (snapshot format, kernel build, guest RAM), lays the disk
// golden under its own disk (lazy overlay, diskPrepare), then copies the parts into its own redissnap rows one at
// a time, each checked against its sha256: the isolate holds one part (1 MiB), never a second copy of the memory.

/** The kernel bundle this Worker is built with: src/unkernel.wasm's sha256 (fetch-kernel.sh KERNEL_SHA). */
export const KERNEL_SHA = "a039a644c159699300b951a8ae2b1bbd1f97aeb7981474c7a17f414149c1ed54";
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
		else { await bucket.put(key, p, { sha256: sha }); uploaded++; }
		out.push({ sha256: sha, bytes: p.byteLength });
		bytes += p.byteLength;
	}
	return { parts: out, bytes, uploaded, reused };
}

/** Read the parts in order, each checked against its sha256, one at a time. */
export async function* readParts(bucket: R2Bucket, m: WarmManifest, onPart: ((i: number, a: { getMs: number; bodyMs: number; bytes: number; key: string }) => void) | null = null, delayMs = 0): AsyncGenerator<Uint8Array> {
	for (const [i, p] of m.parts.entries()) {
		const t0 = Date.now();
		// delayMs (E2E_HOOKS only, trace stage): an artificial wait in part 1's read, to check it lands in that part's span.
		if (delayMs > 0 && i === 1) await new Promise((r) => setTimeout(r, delayMs));
		const o = await bucket.get(warmPartKey(p.sha256));
		if (!o) throw new Error(`warm image ${m.name}: part ${i} (${p.sha256.slice(0, 12)}) is missing`);
		const t1 = Date.now();
		const b = new Uint8Array(await o.arrayBuffer());
		onPart?.(i, { getMs: t1 - t0, bodyMs: Date.now() - t1, bytes: b.byteLength, key: p.sha256.slice(0, 12) });
		if (b.byteLength !== p.bytes || (await sha256Hex(b)) !== p.sha256) throw new Error(`warm image ${m.name}: part ${i} does not match its sha256`);
		yield b;
	}
}

export async function warmManifest(bucket: R2Bucket, name: string): Promise<WarmManifest | null> {
	const o = await bucket.get(warmManifestKey(name));
	return o ? await o.json<WarmManifest>() : null;
}

/**
 * The guest's per-clone hygiene after a restore (run as root, before anything else): mix host randomness into the
 * kernel's pool and force the CRNG to reseed (RNDRESEEDCRNG, _IO('R', 7) = 0x5207, through python3 when the image
 * has it; else the write alone, which mixes but does not rekey: see warm e2e), then a fresh machine-id and hostname,
 * and the clone's identity: /run/clone-generation (restores since the image, +1 each) and /run/clone-id (random).
 */
export function hygieneScript(seed: Uint8Array, hostname: string, reseed: boolean, opts: { stamp: boolean; sleepS: number } = { stamp: false, sleepS: 0 }): string {
	let bin = "";
	for (const b of seed) bin += String.fromCharCode(b);
	const b64 = btoa(bin);
	const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
	const mid = hex(seed.subarray(0, 16)), cloneId = hex(seed.subarray(16, 32));
	const lines = [
		reseed ? `printf %s ${b64} | base64 -d > /dev/urandom` : ": no reseed",
		reseed ? `if command -v python3 >/dev/null; then python3 -c 'import fcntl,os; fd=os.open("/dev/urandom",os.O_WRONLY); fcntl.ioctl(fd,0x5207); print("reseed=ioctl")'; else echo reseed=mix-only; fi` : "echo reseed=off",
		`printf '%s\\n' ${mid} > /etc/machine-id`,
		`hostname ${hostname} 2>/dev/null; printf '%s\\n' ${hostname} > /etc/hostname`,
		// Per-clone identity (docs/clone-rng.md): boot_id is the image's; these change on every restore.
		`g=$(cat /run/clone-generation 2>/dev/null || echo 0); echo $((g + 1)) > /run/clone-generation; printf '%s\\n' ${cloneId} > /run/clone-id`,
		`echo machine_id=$(cat /etc/machine-id) hostname=$(hostname) clone_generation=$(cat /run/clone-generation)`,
	];
	const cmds: [string, string][] = [["urandom", lines[0]!], ["reseed", lines[1]!], ["machineId", lines[2]!], ["hostname", lines[3]!], ["cloneId", lines[4]!], ["report", lines[5]!]];
	if (opts.sleepS > 0) cmds.unshift(["injectedSleep", `sleep ${opts.sleepS}`]);
	// Traced: a guest-clock stamp (stampCmd) before the first command and after each one.
	return opts.stamp ? [stampCmd("begin"), ...cmds.flatMap(([n, c]) => [c, stampCmd(n)])].join("\n") : cmds.map(([, c]) => c).join("\n");
}

/**
 * Guest check before an image is made (docs/clone-rng.md): every process that maps OpenSSL's libcrypto must also
 * map clonerng.so (LD_PRELOAD), and every node process must have the clonerng.cjs preload in NODE_OPTIONS; a
 * process that holds its own random state would hand every clone the same bytes. Prints one
 * `unshimmed <pid> <why> <cmdline>` line per offender (none = pass). Run as root (other users' /proc/<pid>/maps).
 * Not seen: a program with OpenSSL linked statically, or its own generator (Math.random, Python's random).
 */
export const CLONE_RNG_CHECK = [
	`for d in /proc/[0-9]*; do p=\${d#/proc/}; [ "$p" = $$ ] && continue; m=$(cat $d/maps 2>/dev/null) || continue; c=$(tr '\\0' ' ' < $d/cmdline 2>/dev/null | cut -c1-120)`,
	`case "$m" in *libcrypto.so*) case "$m" in *clonerng.so*) ;; *) echo "unshimmed $p libcrypto-without-clonerng.so $c";; esac;; esac`,
	`case "$(readlink $d/exe)" in */node) tr '\\0' '\\n' < $d/environ | grep -q '^NODE_OPTIONS=.*clonerng\\.cjs' || echo "unshimmed $p node-without-clonerng.cjs $c";; esac; done; echo clonerng_check=done`,
].join("\n");
