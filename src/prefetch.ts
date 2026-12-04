// SPDX-License-Identifier: MIT
// Predictive prefetch from recorded fault traces.
//
// RECORD: while a phase runs on a lazy disk ("restore": the RAM-snapshot restore of a clone; "cmd:<hash>": one
// web exec), SqlStore records the first read of each golden chunk: chunk, ms since the phase began, and whether
// the guest waited on the network for it (store.ts Recording). After the phase, the sequence is merged into the
// image's profile for that key, an R2 object `prof/<image>/<key>.json`: per chunk the runs it was seen in and up to
// TIMES_MAX first-touch times; order = median first touch. Capped at PROFILE_MAX chunks.
// PREDICT: at the next phase with that key, its chunks are fetched in profile order, `par` at a time, into the
// vm's read-through rows (store.ts Prefetcher). A guest read of a chunk in flight waits on that fetch.
// ONLINE (no profile for the key): on a guest stall at chunk c, the chunks that followed c in any profile of this
// image (first-order successor table) are queued, up to ONLINE_DEPTH steps along the most frequent successor.
// PACK: a profile's chunks in profile order, contiguous, as one content-addressed range object (1 MiB blocks
// through ImageRange), so prefetch is a few 1 MiB reads; every 64 KiB slice is checked against the image index.

export const PROFILE_MAX = 4096;
export const TIMES_MAX = 9;
export const ONLINE_DEPTH = 16;
export const PACK_LOG2 = 20;

/** One first read of a golden chunk in a phase: ms since the phase began; how the guest got it. */
export type Touch = { c: number; t: number; how: "local" | "wait" | "fetch" };
export type PhaseKey = "restore" | `cmd:${string}`;

export interface ProfileChunk { c: number; k: number; ts: number[] }
export interface Pack { root: string; log2: number; chunks: number[]; bytes: number }
export interface Profile { format: 1; image: string; key: PhaseKey; kib: number; runs: number; chunks: ProfileChunk[]; pack: Pack | null; at: string }

/** Prefetch switches for one exec (web exec body `pf`); defaults: everything on (automatic). */
/** ra: the sequential readahead (chunks) while a phase has a profile; -1: the source's own (RangeOpts.readahead).
 * early: on a restore, start the command's profile prefetch with the restore's, before the guest runs the command. */
export interface PfOpts { record: boolean; profile: boolean; online: boolean; pack: boolean; par: number; ra: number; early: boolean }
export const PF_DEFAULTS: PfOpts = { record: true, profile: true, online: true, pack: true, par: 16, ra: -1, early: false };
export const PF_OFF: PfOpts = { record: true, profile: false, online: false, pack: false, par: 16, ra: -1, early: false };

export function pfOpts(v: unknown): PfOpts {
	if (v === "off") return PF_OFF;
	if (typeof v !== "object" || v === null) return PF_DEFAULTS;
	const o = v as Record<string, unknown>, b = (k: keyof PfOpts) => typeof o[k] === "boolean" ? o[k] as boolean : PF_DEFAULTS[k] as boolean;
	const par = Number(o.par), ra = Number(o.ra);
	return { record: b("record"), profile: b("profile"), online: b("online"), pack: b("pack"), par: [1, 2, 4, 8, 16, 32, 64].includes(par) ? par : PF_DEFAULTS.par, ra: Number.isInteger(ra) && ra >= 0 && ra <= 64 ? ra : -1, early: b("early") };
}

async function hex(s: string): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** The command's key: sha256 of the command with runs of whitespace collapsed and trimmed (first 16 hex). */
export async function cmdKey(cmd: string): Promise<PhaseKey> { return `cmd:${(await hex(cmd.trim().replace(/\s+/g, " "))).slice(0, 16)}`; }
/** An image's profile namespace: sha256 of its golden version (lazy.version). */
export async function imageId(version: string): Promise<string> { return (await hex(version)).slice(0, 16); }
export const profileKey = (image: string, key: PhaseKey): string => `prof/${image}/${key.replace(":", "-")}.json`;
export const profilePrefix = (image: string): string => `prof/${image}/`;

const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; };
export const profileOrder = (p: Profile): number[] => p.chunks.map((x) => x.c);

/** Merge one run's touches into a profile (or start one). Order: median first touch; a chunk keeps its run count k. */
export function mergeProfile(old: Profile | null, image: string, key: PhaseKey, kib: number, run: Touch[]): Profile {
	const m = new Map<number, ProfileChunk>((old?.chunks ?? []).map((x) => [x.c, { c: x.c, k: x.k, ts: [...x.ts] }]));
	for (const t of run) {
		const x = m.get(t.c);
		if (x) { x.k++; x.ts.push(t.t); if (x.ts.length > TIMES_MAX) x.ts.shift(); } else m.set(t.c, { c: t.c, k: 1, ts: [t.t] });
	}
	const chunks = [...m.values()].sort((a, b) => median(a.ts) - median(b.ts) || a.c - b.c).slice(0, PROFILE_MAX);
	return { format: 1, image, key, kib, runs: (old?.runs ?? 0) + 1, chunks, pack: old?.pack ?? null, at: new Date().toISOString() };
}

/** First-order successor table over all profiles of an image: c -> the chunk that most often came next. */
export function successors(ps: Profile[]): Map<number, number> {
	const n = new Map<number, Map<number, number>>();
	for (const p of ps) {
		const o = profileOrder(p);
		for (let i = 0; i + 1 < o.length; i++) {
			const a = n.get(o[i]!) ?? new Map<number, number>();
			a.set(o[i + 1]!, (a.get(o[i + 1]!) ?? 0) + 1);
			n.set(o[i]!, a);
		}
	}
	return new Map([...n].map(([c, a]) => [c, [...a].sort((x, y) => y[1] - x[1])[0]![0]]));
}

/** Profiles of an image (for the successor table), at most 64. */
export async function loadProfiles(bucket: R2Bucket, image: string): Promise<Profile[]> {
	const l = await bucket.list({ prefix: profilePrefix(image), limit: 64 });
	const out = await Promise.all(l.objects.map((o) => bucket.get(o.key).then((r) => r ? r.json<Profile>() : null)));
	return out.filter((p): p is Profile => p !== null && p.format === 1);
}
