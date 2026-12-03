// SPDX-License-Identifier: MIT
// A host-materialized dependency tree (deps/<depKey>.tar, run.ts depsFor) as CheckoutCache packs plus a manifest
// (checkout/<depKey>/), which knode serves as its node_modules overlay (src/knode/overlay.ts).
import { readTar } from "./materialize.ts";
import { overlayProblem, type DepManifest } from "../knode/overlay.ts";

/** The tree as CheckoutCache packs (checkout/<depKey>/): knode reads it through its overlay instead of the VM's disk. */
export type PackRow = { ok: true; hit: boolean; ms: number; packs: number; files: number; big: number } | { ok: false; ms: number; reason: string };
/** The R2 calls used (a test passes an in-memory bucket). */
export type PackBucket = Pick<R2Bucket, "head" | "get" | "put">;

/** A dependency tree's CheckoutCache packs: DEP_PACK each (small, so the Loader isolate fetches only the packs of the
 * files a task reads), a larger file in its own pack up to DEP_FILE_MAX (the CheckoutCache object limit). */
const DEP_PACK = 1 << 20, DEP_FILE_MAX = 8 << 20;
/** Write checkout/<depKey>/p<N> + manifest from deps/<depKey>.tar, streamed (one pack buffered). A hit is one R2 head.
 * Not ok (the shard unpacks the tar instead) when a symlink leaves node_modules. The
 * manifest goes last, so a partial set is never read. */
export async function depPacks(r2: PackBucket, depKey: string): Promise<PackRow> {
	const t0 = Date.now(), mk = `checkout/${depKey}/manifest`;
	if (await r2.head(mk)) return { ok: true, hit: true, ms: Date.now() - t0, packs: -1, files: -1, big: -1 };
	const tar = await r2.get(`deps/${depKey}.tar`);
	if (!tar) return { ok: false, ms: Date.now() - t0, reason: `deps/${depKey}.tar missing` };
	const man: DepManifest = { tree: depKey, mtime: 0, files: {}, links: {}, dirs: [] };
	const dirs: string[] = [];
	let buf: Uint8Array[] = [], n = 0, packs = 0, big = 0, reason: string | null = null;
	const flush = async () => { if (!n) return; const a = new Uint8Array(n); let o = 0; for (const b of buf) { a.set(b, o); o += b.length; } await r2.put(`checkout/${depKey}/p${packs}`, a); packs++; buf = []; n = 0; };
	await readTar(tar.body, async (e, body) => {
		const p = e.path.replace(/\/+$/, "");
		if (e.type === "5") { dirs.push(p); return; }
		if (e.type === "2") { man.links![p] = e.linkpath; return; }
		if (e.type !== "0") { reason ??= `${p}: tar type ${e.type}`; return; }
		// Over DEP_FILE_MAX (a native binary, e.g. TypeScript 7's 22 MB tsc): listed with no pack, so it stats but a read
		// is EFBIG. knode cannot run it anyway; a guest shard unpacks the whole tar.
		if (e.size > DEP_FILE_MAX) { man.files[p] = ["", 0, e.size, e.mode]; big++; return; }
		// An empty file points into p0, which always exists (a marker's pack must be fetchable).
		if (e.size === 0) { man.files[p] = ["p0", 0, 0, e.mode]; return; }
		if (n && n + e.size > DEP_PACK) await flush();
		man.files[p] = [`p${packs}`, n, e.size, e.mode];
		for await (const c of body) { buf.push(c.slice()); n += c.length; }
	});
	await flush();
	if (packs === 0) { await r2.put(`checkout/${depKey}/p0`, new Uint8Array(0)); packs = 1; }
	man.dirs = dirs;
	reason ??= overlayProblem(man);
	if (reason !== null) return { ok: false, ms: Date.now() - t0, reason: reason.slice(0, 300) };
	await r2.put(mk, JSON.stringify(man));
	return { ok: true, hit: false, ms: Date.now() - t0, packs, files: Object.keys(man.files).length, big };
}

