// SPDX-License-Identifier: MIT
// Translated modules loaded by hash (DO side). An image manifest (R2 image/<name>.json) names the kernel, the VM glue
// (src/vmhost.ts bundled) and its translated binaries {path, elf: sha256(ELF bytes), module: aot/<elf>-<translator>.wasm,
// sha: sha256(module bytes)}. Every object is content-addressed and read through the cached Store entrypoint (Workers
// Cache, immutable). The VM runs in a Worker-Loader isolate whose WorkerCode declares kernel + modules; its id is
// derived from the hashes, so identical images share one compiled isolate. Publishing a module is an R2 put plus a
// manifest update: no deploy.
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { BlockDevice } from "../unkernel/js/core/block.ts";
import type { Relay, VmArgs, VmResult } from "./vmhost.ts";

export interface ManifestBinary { path: string; elf: string; module: string; sha: string }
export interface Manifest { kernel: string; glue: string; binaries: ManifestBinary[] }

const IMMUTABLE = "public, max-age=31536000, immutable";
const HEX64 = /^[0-9a-f]{64}$/;

/** GET /o/<key>: an R2 object. Content-addressed keys are cached for a year; image/ manifests and misses are not. */
export class Store extends WorkerEntrypoint<{ GOLDEN: R2Bucket }> {
	async fetch(req: Request): Promise<Response> {
		const key = decodeURIComponent(new URL(req.url).pathname.slice(3));
		const o = await this.env.GOLDEN.get(key);
		// A miss must not be cached (errors with a long max-age are stored: cachelab RESULT trap 2).
		if (!o) return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
		const cc = key.startsWith("image/") ? "no-store" : IMMUTABLE;
		return new Response(o.body, { headers: { "cache-control": cc, "content-length": String(o.size), "x-fetched": new Date().toISOString() } });
	}
}

interface StoreNs { fetch(url: string): Promise<Response> }
export interface Fetched { bytes: ArrayBuffer; ms: number; cache: string | null }

async function get(store: StoreNs, key: string): Promise<Fetched> {
	const t = Date.now(), r = await store.fetch(`https://store/o/${encodeURIComponent(key)}`);
	if (r.status !== 200) throw new Error(`store ${key}: ${r.status}`);
	const bytes = await r.arrayBuffer();
	return { bytes, ms: Date.now() - t, cache: r.headers.get("cf-cache-status") };
}

async function sha256(b: ArrayBuffer): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Fetch `key` and check its bytes against `sha` (a corrupted or substituted object is refused, not run). */
async function verified(store: StoreNs, key: string, sha: string): Promise<Fetched> {
	if (!HEX64.test(sha)) throw new Error(`bad sha for ${key}`);
	const f = await get(store, key), got = await sha256(f.bytes);
	if (got !== sha) throw new Error(`${key}: sha256 ${got} != ${sha}`);
	return f;
}

export async function readManifest(store: StoreNs, image: string): Promise<Manifest> {
	const m = JSON.parse(new TextDecoder().decode((await get(store, `image/${image}.json`)).bytes)) as Manifest;
	if (!HEX64.test(m.kernel) || !HEX64.test(m.glue) || !Array.isArray(m.binaries)) throw new Error(`manifest ${image}: bad shape`);
	return m;
}

/** The loader id: same kernel + glue + module set = same isolate (and compiled code). */
export async function loaderId(m: Manifest): Promise<string> {
	const set = m.binaries.map((b) => b.sha).sort().join(",");
	return `vm:${m.kernel.slice(0, 16)}:${m.glue.slice(0, 16)}:${(await sha256(new TextEncoder().encode(set).buffer as ArrayBuffer)).slice(0, 32)}`;
}

/** The data disk as an RPC target the loaded isolate calls; one call = one block request. */
export class DiskRelay extends RpcTarget implements Relay {
	constructor(private readonly disk: BlockDevice) { super(); }
	async read(off: number, len: number): Promise<Uint8Array> { const b = new Uint8Array(len); await this.disk.read(off, [b]); return b; }
	async write(off: number, data: Uint8Array): Promise<void> { await this.disk.write(off, [data]); }
	async flush(): Promise<void> { await this.disk.flush?.(); }
	async ping(): Promise<number> { return Date.now(); }
}

interface WorkerCode { compatibilityDate: string; compatibilityFlags: string[]; mainModule: string; modules: Record<string, string | { wasm: ArrayBuffer }>; globalOutbound: null }
interface Loader { get(id: string, cb: () => Promise<WorkerCode>): { getEntrypoint(): { run(a: VmArgs, r: Relay): Promise<VmResult> } } }

export interface LoadStats { id: string; callbackRan: boolean; fetch: { key: string; bytes: number; ms: number; cache: string | null }[]; fetchMs: number; moduleBytes: number; kernelBytes: number }

/** Run `a` in the image's loaded isolate. The callback (fetch + verify + declare) runs only when the id is not loaded. */
export async function runLoaded(loader: Loader, store: StoreNs, m: Manifest, a: VmArgs, relay: Relay): Promise<{ load: LoadStats; result: VmResult }> {
	const id = await loaderId(m);
	const load: LoadStats = { id, callbackRan: false, fetch: [], fetchMs: 0, moduleBytes: 0, kernelBytes: 0 };
	const stub = loader.get(id, async () => {
		load.callbackRan = true;
		const t = Date.now();
		const [kernel, glue, ...mods] = await Promise.all([verified(store, `kernel/${m.kernel}.wasm`, m.kernel), verified(store, `glue/${m.glue}.js`, m.glue), ...m.binaries.map((b) => verified(store, b.module, b.sha))]);
		load.fetchMs = Date.now() - t;
		const keys = [`kernel/${m.kernel}.wasm`, `glue/${m.glue}.js`, ...m.binaries.map((b) => b.module)];
		[kernel, glue, ...mods].forEach((g, i) => load.fetch.push({ key: keys[i] ?? "?", bytes: g.bytes.byteLength, ms: g.ms, cache: g.cache }));
		load.kernelBytes = kernel.bytes.byteLength;
		const modules: WorkerCode["modules"] = { "main.js": new TextDecoder().decode(glue.bytes), "kernel.wasm": { wasm: kernel.bytes } };
		mods.forEach((g, i) => { modules[`m${i}.wasm`] = { wasm: g.bytes }; load.moduleBytes += g.bytes.byteLength; });
		modules["mods.js"] = mods.map((_, i) => `import m${i} from "./m${i}.wasm";`).join("\n") + `\nexport default [${mods.map((_, i) => `m${i}`).join(", ")}];\n`;
		return { compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules, globalOutbound: null };
	});
	const result = await stub.getEntrypoint().run(a, relay);
	return { load, result };
}
