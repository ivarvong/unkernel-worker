// SPDX-License-Identifier: MIT
// The kernels alive in this isolate, and a memory budget for them. VM objects of one class can share an isolate, and
// an isolate has 128 MB: two booted kernels (a 96 MiB web kernel and a 112 MiB /run/) exceed it, the isolate is
// killed, and every object in it resets ("Durable Object reset because its code was updated"). We cannot choose
// placement, so before a kernel boots: idle web kernels in this isolate are stopped first (b), then the new guest is
// shrunk to what fits (a; at least MIN_MIB, swap covers the rest), else the boot is refused (c: 503, Retry-After).
// A kernel alone in its isolate always gets what it asked for (as before).
import { pulseStats } from "./store.ts";
import { baseImageBytes } from "./base-image.ts";

/**
 * Guest RAM of all kernels in one isolate together (MiB); the rest of 128 MB is the Worker, block caches, and the
 * base images (base-image.ts: one shared copy per pinned image, 3.9 MiB today; isolateInfo().baseImageMiB).
 */
export const DEFAULT_BUDGET_MIB = 110;
/** ISOLATE_BUDGET_MIB (var) or 110. Local dev has no 128 MB isolate limit and runs every object in one isolate: e2e sets it higher there. */
export function isolateBudget(env: unknown): number { const n = Number((env as { ISOLATE_BUDGET_MIB?: unknown } | undefined)?.ISOLATE_BUDGET_MIB); return Number.isFinite(n) && n >= 48 ? n : DEFAULT_BUDGET_MIB; }
/** The least guest RAM a kernel is given (a kernel plus swap writeback needs it: 48 MiB OOM-killed under swap in prod). */
export const MIN_MIB = 64;
/** A web kernel idle this long may be stopped for another kernel. */
export const EVICT_IDLE_MS = 10_000;

interface Live { kind: string; vm: string; mib: number; since: number; idleMs?: () => number; stop?: () => Promise<boolean> }
const live = new Map<symbol, Live>();
let id: string | undefined;
/** A random id for this isolate (made on first use: random values are not allowed at module scope). */
export function isolateId(): string { return (id ??= crypto.randomUUID().slice(0, 8)); }
const used = () => { let n = 0; for (const l of live.values()) n += l.mib; return n; };

export function isolateInfo(): Record<string, unknown> {
	return { id: isolateId(), kernels: live.size, wasmMiB: used(), live: [...live.values()].map((l) => `${l.kind}:${l.vm}:${l.mib}`), baseImageMiB: Math.round(baseImageBytes() / 1048576 * 10) / 10, crossObjectPulses: pulseStats.crossObject };
}

export class IsolateBusy extends Error {}

/**
 * Reserve `want` MiB for a kernel of `kind` on `vm`. Returns the MiB granted (want, or less with canShrink) and a
 * token for release(). `force`: never refuse (a job hop's restore must have its snapshot's size).
 */
export async function admit(kind: string, vm: string, want: number, opts: { canShrink?: boolean; force?: boolean; budget?: number; idleMs?: () => number; stop?: () => Promise<boolean> } = {}): Promise<{ mib: number; token: symbol; evicted: string[]; isolate: Record<string, unknown> }> {
	const evicted: string[] = [], BUDGET_MIB = opts.budget || DEFAULT_BUDGET_MIB;
	if (live.size && used() + want > BUDGET_MIB) {
		const idle = [...live.values()].filter((l) => l.stop && (l.idleMs?.() ?? -1) >= EVICT_IDLE_MS).sort((a, b) => (b.idleMs?.() ?? 0) - (a.idleMs?.() ?? 0));
		for (const l of idle) {
			if (used() + want <= BUDGET_MIB) break;
			if (await l.stop!()) evicted.push(`${l.kind}:${l.vm}:${l.mib}`);
		}
	}
	let mib = want;
	if (live.size && used() + mib > BUDGET_MIB && !opts.force) {
		const room = BUDGET_MIB - used();
		if (opts.canShrink && room >= MIN_MIB) mib = Math.floor(room);
		else throw new IsolateBusy(`isolate ${isolateId()} busy: ${used()} MiB of ${BUDGET_MIB} in ${live.size} kernel(s) (${[...live.values()].map((l) => `${l.kind}:${l.vm}:${l.mib}`).join(", ")}), ${want} MiB asked`);
	}
	const token = Symbol(kind);
	live.set(token, { kind, vm, mib, since: Date.now(), ...(opts.idleMs ? { idleMs: opts.idleMs } : {}), ...(opts.stop ? { stop: opts.stop } : {}) });
	return { mib, token, evicted, isolate: isolateInfo() };
}

export function release(token: symbol | undefined): void { if (token) live.delete(token); }

// ---- Transient bytes: one isolate-wide budget for large short-lived buffers (a wasm module received over vsock,
// an upload body, a guest HTTP body). Guest RAM is fixed per kernel (admit above); these come on top of it, and two
// 15.7 MB modules held at once next to a 96 MiB guest exceeded the isolate's limit: the platform reset the isolate,
// every disk save after it failed, and the run's writes were lost. A holder reserves its bytes first and releases
// them when done; a reservation that cannot fit waits (backpressure) up to waitMs, then is refused (the caller
// answers 413/503 or fails the guest's call), so these buffers can never take the isolate over its limit.

/** The isolate's memory limit: 128 MB (122 MiB). */
export const ISOLATE_LIMIT_MIB = 122;
/**
 * Fixed overhead not reserved per allocation (the Worker's heap, kernel code, stacks, block and row caches' working
 * set), MiB. ISOLATE_FIXED_MIB (var) overrides it.
 */
export const FIXED_MIB = 12;
/** Guest RAM a kernel may be admitted with when it is alone: the limit minus fixed overhead, base images and MIN_TRANSIENT_MIB. */
export const MIN_TRANSIENT_MIB = 4;

/** A reservation's outcome: granted (release exactly once) or refused with the reason. */
export type Reservation =
	| { readonly kind: "granted"; readonly bytes: number; readonly release: () => void }
	| { readonly kind: "refused"; readonly bytes: number; readonly reason: string };

let held = 0, peak = 0, refused = 0, waited = 0, testBudget: number | null = null;
const waiters: Array<() => void> = [];

/** Test only (E2E_HOOKS): a fixed transient budget in bytes, or null for the computed one. */
export function setTransientBudgetForTest(bytes: number | null): void { testBudget = bytes; }

/** Bytes of transient buffers this isolate may hold now: limit - fixed - guests' RAM - base images. */
export function transientBudget(): number {
	if (testBudget !== null) return testBudget;
	return Math.max(0, Math.floor((ISOLATE_LIMIT_MIB - FIXED_MIB - used()) * 1048576 - baseImageBytes()));
}

export function transientInfo(): { heldBytes: number; peakBytes: number; budgetBytes: number; refused: number; waited: number } {
	return { heldBytes: held, peakBytes: peak, budgetBytes: transientBudget(), refused, waited };
}

/**
 * Reserve `bytes` of transient memory for `what`. Waits while other holders hold it (up to waitMs), refuses at once
 * when it cannot fit even with nothing else held.
 */
export async function reserve(what: string, bytes: number, waitMs = 30_000): Promise<Reservation> {
	const refuse = (why: string): Reservation => { refused++; return { kind: "refused", bytes, reason: `${what}: ${bytes} B ${why} (isolate ${isolateId()}: transient ${held} B held of ${transientBudget()} B, guests ${used()} MiB of ${ISOLATE_LIMIT_MIB})` }; };
	if (bytes > transientBudget()) return refuse("exceeds the isolate's transient budget");
	const until = Date.now() + waitMs;
	while (held + bytes > transientBudget()) {
		if (Date.now() >= until) return refuse(`did not fit within ${waitMs} ms`);
		waited++;
		await new Promise<void>((res) => { const t = setTimeout(res, Math.min(1000, Math.max(1, until - Date.now()))); waiters.push(() => { clearTimeout(t); res(); }); });
	}
	held += bytes; peak = Math.max(peak, held);
	let done = false;
	return { kind: "granted", bytes, release: () => { if (done) return; done = true; held -= bytes; for (const w of waiters.splice(0)) w(); } };
}
