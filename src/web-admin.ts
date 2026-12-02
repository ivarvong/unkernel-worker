// SPDX-License-Identifier: MIT
// /vm/<vm>/web[/<op>]: the admin control plane of a VM's web kernel (bearer RUN_TOKEN; docs/fastapi/README.md).
// The route and its body parse once into a WebAdmin value; index.ts only dispatches on `op`. Pure, so
// test/web-admin.test.ts runs it under plain Node.

import { publicPolicy } from "./public-http.ts";

/** A VM id: the name of its Durable Object is run-<id>. */
export type VmId = string & { readonly __brand: "VmId" };
const VM_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function vmId(s: string): VmId | undefined { return VM_ID.test(s) ? (s as VmId) : undefined; }

export type BenchCase = "health" | "get" | "post";
/**
 * A Worker-clock bench of the VM's /http (stub.fetch from this Worker; no client network in the numbers):
 * - load: n requests at concurrency c
 * - idle: n sequential GETs, each after idleMs of nothing (does an idle keep-alive connection survive?)
 */
export type BenchSpec =
	| { readonly mode: "load"; readonly case: BenchCase; readonly c: number; readonly n: number }
	| { readonly mode: "idle"; readonly case: "health" | "get"; readonly n: number; readonly idleMs: number };

export type WebAdmin =
	| { readonly op: "stats" }
	| { readonly op: "traces" }
	| { readonly op: "telemetry"; readonly on: boolean }
	| { readonly op: "bench"; readonly spec: BenchSpec }
	| { readonly op: "snapshot"; readonly hold: "stop" | "continue" }
	| { readonly op: "restore" }
	| { readonly op: "stop" }
	/** Delete all of the VM's storage (disk, snapshot, traces). Never a public VM; the body must repeat the id. */
	| { readonly op: "destroy" };

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: 400 | 404 | 405; readonly message: string };
const bad = (status: 400 | 404 | 405, message: string): Parsed<never> => ({ ok: false, status, message });
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
	const x = Math.floor(Number(v));
	return Number.isFinite(x) && x !== 0 ? Math.max(lo, Math.min(hi, x)) : dflt;
};
const obj = (b: unknown): Record<string, unknown> => (typeof b === "object" && b !== null ? (b as Record<string, unknown>) : {});

export function parseBench(body: unknown): Parsed<BenchSpec> {
	const b = obj(body);
	const kase = b.kind ?? "health";
	if (kase !== "health" && kase !== "get" && kase !== "post") return bad(400, "kind: health | get | post\n");
	if (b.idleMs !== undefined) {
		if (kase === "post") return bad(400, "an idle bench is GET only\n");
		return ok({ mode: "idle", case: kase, n: clampInt(b.n, 1, 20, 6), idleMs: clampInt(b.idleMs, 1, 15_000, 5200) });
	}
	return ok({ mode: "load", case: kase, c: clampInt(b.c, 1, 16, 1), n: clampInt(b.n, 1, 300, 50) });
}

export const WEB_PATH = /^\/vm\/([A-Za-z0-9_-]{1,64})\/web(?:\/([a-z]+))?$/;

/** The op for METHOD /vm/<vm>/web[/<sub>] with a JSON body (undefined if absent or not JSON). */
export function parseWebAdmin(vm: VmId, method: string, sub: string | undefined, body: unknown): Parsed<WebAdmin> {
	const b = obj(body);
	const want = (m: string, v: WebAdmin): Parsed<WebAdmin> => (method === m ? ok(v) : bad(405, "method not allowed\n"));
	switch (sub) {
		case undefined:
			if (method === "GET") return ok({ op: "stats" });
			if (method !== "DELETE") return bad(405, "method not allowed\n");
			if (publicPolicy(vm)) return bad(400, "a public vm cannot be destroyed\n");
			if (b.confirm !== vm) return bad(400, `destroy needs {"confirm":"${vm}"}\n`);
			return ok({ op: "destroy" });
		case "traces": return want("GET", { op: "traces" });
		case "telemetry": return want("POST", { op: "telemetry", on: b.on === true });
		case "bench": {
			if (method !== "POST") return bad(405, "method not allowed\n");
			const s = parseBench(body);
			return s.ok ? ok({ op: "bench", spec: s.value }) : s;
		}
		case "snapshot": return want("POST", { op: "snapshot", hold: b.hold === "stop" ? "stop" : "continue" });
		case "restore": return want("POST", { op: "restore" });
		case "stop": return want("POST", { op: "stop" });
		default: return bad(404, "not found\n");
	}
}
