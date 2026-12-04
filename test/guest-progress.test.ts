// SPDX-License-Identifier: MIT
// A guest shard's progress from its /job output tail, read on every poll (src/ci-server/guest-progress.ts). Wave 12: a
// cold mapbox/delaunator guest shard showed vm "", setupMs null and its install pending for 450-530 s, because the
// coordinator read the output only after the job ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guestProgress } from "../src/ci-server/guest-progress.ts";

const tags = ["npmrc", "node", "install:.", "test/5.3"];
// The job's output starts with the script's own text (every "UKTASK <tag> RC=$rc" and "echo setup-ok" in it).
const script = `cd /home/user/w; echo setup-ok\nexport npm_config_maxsockets=4; echo "UKTASK npmrc RC=0"\n{ node -v; } > ~/o 2>&1; rc=$?; echo "UKTASK node RC=$rc"\n{ tar xf - \n} > ~/o 2>&1; rc=$?; echo "UKTASK install:. RC=$rc"\n{ node test/test.js\n} > ~/o 2>&1; rc=$?; echo "UKTASK test/5.3 RC=$rc"\n`;
// What the job's outTail held at successive polls of one run, in order.
const polls = [
	script,
	`${script}setup-ok\n`,
	`${script}setup-ok\nUKTASK npmrc RC=0\nUKTASK node RC=0\nv24.11.1\n10.9.4\n`,
	`${script}setup-ok\nUKTASK npmrc RC=0\nUKTASK node RC=0\nv24.11.1\n10.9.4\nUKTASK install:. RC=0\nUKTASK test/5.3 RC=1\n✖ issue #44\n`,
];

test("guest progress: the script's own text is not a result; nothing before setup-ok", () => {
	const p = guestProgress(polls[0]!, tags, false);
	assert.equal(p.setupOk, false);
	assert.deepEqual(p.steps, [null, null, null, null]);
	assert.deepEqual(guestProgress(polls[0]!, tags, true).steps, [null, null, null, null], "fail closed when the job ended without setup-ok");
});

test("guest progress: setup and finished steps show while the job still runs (the wave-12 stall)", () => {
	assert.equal(guestProgress(polls[1]!, tags, false).setupOk, true, "setup-ok seen mid-run");
	const p2 = guestProgress(polls[2]!, tags, false);
	assert.deepEqual(p2.steps[0], { rc: 0, out: "UKTASK npmrc RC=0" }, "npmrc complete: node's result line follows it");
	assert.equal(p2.steps[1], null, "node: its log may still be printing (no later result line yet)");
	const p3 = guestProgress(polls[3]!, tags, false);
	assert.deepEqual(p3.steps[1], { rc: 0, out: "UKTASK node RC=0\nv24.11.1\n10.9.4" });
	assert.deepEqual(p3.steps[2], { rc: 0, out: "UKTASK install:. RC=0" }, "install passed before the job ends");
	assert.equal(p3.steps[3], null, "last step: complete only when the job has ended");
});

test("guest progress: at the end the last step's segment and rc count", () => {
	const p = guestProgress(polls[3]!, tags, true);
	assert.deepEqual(p.steps.map((x) => x?.rc ?? null), [0, 0, 0, 1]);
	assert.equal(p.steps[3]!.out, "UKTASK test/5.3 RC=1\n✖ issue #44\n");
});

test("guest progress: a step that scrolled out of the tail, or never ran, stays null", () => {
	const tail = "setup-ok\nUKTASK test/5.3 RC=0\nok\n";
	assert.deepEqual(guestProgress(tail, tags, true).steps.map((x) => x?.rc ?? null), [null, null, null, 0]);
	assert.deepEqual(guestProgress("\nUKTASK npmrc RC=0", ["npmrc"], true).steps, [null], "marker at index 0 terminates (no setup-ok)");
});
