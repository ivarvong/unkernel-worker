// SPDX-License-Identifier: MIT
// GoldenReader: the read-only path from a lazy shard (store.ts) to the golden disks in R2. The CI Worker
// holds the bucket binding; the VM Worker binds this entrypoint (GOLDEN_RPC) and can then only read
// golden chunk layouts through it: no writes, no other keys, no listing. It is the first half of the
// runner split the sec review asked for (a runner that holds no R2 binding); exports and golden builds
// still use the VM Worker's GOLDEN binding.
import { WorkerEntrypoint } from "cloudflare:workers";
import { CHUNK_KIBS, chunkKey, type ChunkIndex } from "./store.ts";

const PREFIX = /^golden\/[A-Za-z0-9._-]{1,64}\/(?:[a-z0-9]+-[a-f0-9]{8}\/)?$/;

function check(prefix: string, kib: number): void {
	if (typeof prefix !== "string" || !PREFIX.test(prefix)) throw new Error("bad golden prefix");
	if (!(CHUNK_KIBS as readonly number[]).includes(kib)) throw new Error("bad chunk size");
}

export class GoldenReader extends WorkerEntrypoint<{ GOLDEN: R2Bucket }> {
	async goldenIndex(prefix: string, kib: number): Promise<ChunkIndex | null> {
		check(prefix, kib);
		const o = await this.env.GOLDEN.get(`${prefix}k${kib}/index.json`);
		return o ? await o.json<ChunkIndex>() : null;
	}
	async goldenChunks(prefix: string, kib: number, cs: number[]): Promise<ArrayBuffer[]> {
		check(prefix, kib);
		if (!Array.isArray(cs) || cs.length > 32 || !cs.every((c) => Number.isSafeInteger(c) && c >= 0)) throw new Error("bad chunk list");
		return Promise.all(cs.map(async (c) => {
			const o = await this.env.GOLDEN.get(chunkKey(prefix, kib, c));
			if (!o) throw new Error(`golden chunk ${chunkKey(prefix, kib, c)} is missing`);
			return o.arrayBuffer();
		}));
	}
}
