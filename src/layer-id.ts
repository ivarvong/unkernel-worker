// SPDX-License-Identifier: MIT
// A layer's identity (layers.ts), without the store: the platform (unkernel-ci) computes ids to plan a chain.
// id = sha256(canonical JSON of {parent id, step, inputs}): equal inputs give the same id.

const enc = new TextEncoder();
/** JSON with object keys sorted, so equal inputs give equal bytes. */
export function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
	return JSON.stringify(v);
}
export async function layerId(parent: string | null, step: string, inputs: Record<string, string>): Promise<string> {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(canonical({ parent, step, inputs }))));
	return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** The golden name a layer is known by (diskPrepare, pools). */
export const layerGolden = (id: string): string => `L-${id.slice(0, 40)}`;
