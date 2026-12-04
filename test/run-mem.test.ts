// runMemoryMiB (src/run-mem.ts): the /run/ guest RAM clamp, 48 MiB floor only with wasm-native processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runMemoryMiB } from "../src/run-mem.ts";

test("native runs may ask for 48 MiB, not less (the kernel refuses 16 and 24)", () => {
	assert.equal(runMemoryMiB(48, true, 96), 48);
	assert.equal(runMemoryMiB(56, true, 96), 56);
	assert.equal(runMemoryMiB(16, true, 96), 48);
	assert.equal(runMemoryMiB(0, true, 96), 48);
});
test("runs without native processes keep the 64 MiB floor", () => {
	assert.equal(runMemoryMiB(16, false, 96), 64);
	assert.equal(runMemoryMiB(64, false, 96), 64);
});
test("128 MiB ceiling and default for a non-number", () => {
	assert.equal(runMemoryMiB(512, true, 96), 128);
	assert.equal(runMemoryMiB(512, false, 96), 128);
	assert.equal(runMemoryMiB(Number.NaN, true, 96), 96);
	assert.equal(runMemoryMiB(Number.POSITIVE_INFINITY, false, 96), 96);
});
