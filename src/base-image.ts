// SPDX-License-Identifier: MIT
// The guest's base images (alpine.erofs), pinned by sha256 and loaded once per isolate.
//
// Read order for a boot: (a) this isolate's memory (one copy per image, keyed by sha256); (b) R2, the GOLDEN bucket,
// at the content-addressed key base/sha256/<hex>; (c) the upstream release URL, last resort, after which the bytes
// are written to R2 (one put; a concurrent writer writes the same bytes, so the race is harmless).
// Bytes from R2 or upstream are used only if their sha256 (and size) match the pin. A bad R2 object is deleted and
// the load falls through to upstream; a bad upstream download fails the boot with an error that names both hashes.
// Concurrent boots in one isolate share one in-flight load.
//
// Memory bound: the cache holds only images in IMAGES, one copy each: today 4,046,848 bytes (3.9 MiB) in total.
// isolate.ts reports it (isolateInfo().baseImageMiB) next to the guests' wasm memory.
// Seed a bucket: tools/seed-base-image.sh.
import { memSource } from "./memacct.ts";

export interface PinnedImage {
	readonly sha256: string;
	readonly size: number;
	readonly url: string;
	/**
	 * The base disk's identity in job snapshots (block.ts: a restore refuses a base of another identity). It is the
	 * identity jobs recorded before this module (alpine.erofs#<upstream etag>), kept so snapshots taken before a
	 * deploy still restore after it.
	 */
	readonly identity: string;
}

const RELEASE = "https://github.com/pithings/unkernel/releases/download/v0.3.0-261129-61519ce";

export const IMAGES = {
	"alpine.erofs": {
		sha256: "22e7226a1025ae2bdac7bc82c3508f037c20f73056fe0c8e8b1ae8c0a93b4095",
		size: 4046848,
		url: `${RELEASE}/alpine.erofs`,
		identity: `alpine.erofs#"0x8DF4E5726485CFF"`,
	},
} as const satisfies Record<string, PinnedImage>;

export type ImageName = keyof typeof IMAGES;
export type ImageSource = "memory" | "r2" | "upstream";
/** What the R2 step found: not consulted (no bucket, or memory hit), absent, good, wrong bytes (deleted), or an error. */
export type R2Outcome = "skipped" | "miss" | "hit" | "bad" | "error";

/** Per boot, in the /run/ reply (baseImage). */
export interface ImageStats {
	name: ImageName;
	sha256: string;
	/** Where this boot's bytes came from: memory when another boot in this isolate loaded them (or is loading them). */
	source: ImageSource;
	/** Where the load that filled memory got them. */
	loadedFrom: Exclude<ImageSource, "memory">;
	/** This boot's wait, ms. */
	ms: number;
	/** Always true: unverified bytes are never returned. */
	verified: true;
	r2: R2Outcome;
	/** The R2 write after an upstream load: stored, failed (logged; the boot goes on), or not needed. */
	r2Put: "stored" | "failed" | "none";
}

export interface BaseImage { bytes: Uint8Array; identity: string; stats: ImageStats }

/** Test only (E2E_HOOKS=1): another upstream URL (e.g. an unroutable host), and/or forget this isolate's copy first. */
export interface ImageHooks { upstream?: string; dropMemory?: boolean }

export class BaseImageError extends Error {}

interface Loaded { bytes: Uint8Array; from: Exclude<ImageSource, "memory">; r2: R2Outcome; r2Put: ImageStats["r2Put"] }

const cache = new Map<string, Promise<Loaded>>();
/** sha256 -> bytes held, for the loads that settled. */
const held = new Map<string, number>();

/** Bytes of base images held by this isolate (settled loads). */
memSource("baseImages", () => baseImageBytes());
export function baseImageBytes(): number { let n = 0; for (const v of held.values()) n += v; return n; }

export const imageKey = (sha256: string): string => `base/sha256/${sha256}`;

async function sha256Hex(b: Uint8Array): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
	return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function check(b: Uint8Array, pin: PinnedImage): Promise<string | null> {
	if (b.length !== pin.size) return `size ${b.length}, expected ${pin.size}`;
	const h = await sha256Hex(b);
	return h === pin.sha256 ? null : `sha256 ${h}, expected ${pin.sha256}`;
}

async function fromR2(bucket: R2Bucket | undefined, pin: PinnedImage, log: (m: string) => void): Promise<{ r2: R2Outcome; bytes: Uint8Array | null }> {
	if (!bucket) return { r2: "skipped", bytes: null };
	const key = imageKey(pin.sha256);
	try {
		const o = await bucket.get(key);
		if (!o) return { r2: "miss", bytes: null };
		const b = new Uint8Array(await o.arrayBuffer());
		const bad = await check(b, pin);
		if (bad === null) return { r2: "hit", bytes: b };
		log(`[base-image] R2 ${key}: ${bad}; deleting it and loading upstream`);
		await bucket.delete(key).catch((e) => log(`[base-image] R2 delete ${key}: ${String(e)}`));
		return { r2: "bad", bytes: null };
	} catch (e) {
		log(`[base-image] R2 get ${key}: ${String((e as Error)?.message ?? e)}`);
		return { r2: "error", bytes: null };
	}
}

async function load(bucket: R2Bucket | undefined, name: ImageName, pin: PinnedImage, upstream: string, log: (m: string) => void): Promise<Loaded> {
	const r = await fromR2(bucket, pin, log);
	if (r.bytes) return { bytes: r.bytes, from: "r2", r2: r.r2, r2Put: "none" };
	let res: Response;
	try {
		res = await fetch(upstream);
	} catch (e) {
		throw new BaseImageError(`${name}: not in R2 (${r.r2}) and upstream fetch failed: ${String((e as Error)?.message ?? e)}`);
	}
	if (!res.ok) throw new BaseImageError(`${name}: not in R2 (${r.r2}) and upstream -> ${res.status}`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	const bad = await check(bytes, pin);
	if (bad !== null) throw new BaseImageError(`${name}: upstream ${upstream} gave the wrong bytes (${bad}); refusing to boot from it (R2: ${r.r2})`);
	let r2Put: ImageStats["r2Put"] = "none";
	if (bucket) {
		// Content-addressed: a concurrent writer stores the same bytes. R2 checks the sha256 on upload.
		r2Put = await bucket.put(imageKey(pin.sha256), bytes, { sha256: pin.sha256 }).then(() => "stored" as const, (e) => {
			log(`[base-image] R2 put ${imageKey(pin.sha256)}: ${String((e as Error)?.message ?? e)}`);
			return "failed" as const;
		});
	}
	return { bytes, from: "upstream", r2: r.r2, r2Put };
}

/**
 * The bytes of a pinned base image, verified, for a boot. Never returns bytes that do not match the pin.
 * The returned bytes are shared by every boot in the isolate: read them, never write them.
 */
export async function baseImage(env: unknown, name: ImageName, log: (m: string) => void = () => {}, hooks: ImageHooks = {}): Promise<BaseImage> {
	const t0 = Date.now();
	const pin: PinnedImage = IMAGES[name];
	const bucket = (env as { GOLDEN?: R2Bucket } | undefined)?.GOLDEN;
	if (hooks.dropMemory) { cache.delete(pin.sha256); held.delete(pin.sha256); }
	const hit = cache.get(pin.sha256);
	const p = hit ?? load(bucket, name, pin, hooks.upstream ?? pin.url, log);
	if (!hit) {
		cache.set(pin.sha256, p);
		p.then((l) => { if (cache.get(pin.sha256) === p) held.set(pin.sha256, l.bytes.length); }, () => { if (cache.get(pin.sha256) === p) cache.delete(pin.sha256); });
	}
	const l = await p;
	return {
		bytes: l.bytes,
		identity: pin.identity,
		stats: { name, sha256: pin.sha256, source: hit ? "memory" : l.from, loadedFrom: l.from, ms: Date.now() - t0, verified: true, r2: hit ? "skipped" : l.r2, r2Put: hit ? "none" : l.r2Put },
	};
}
