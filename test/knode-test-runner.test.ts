// node --test test/knode-test-runner.test.ts
// knode's node:test (src/knode/node-test.js) driven the way rt.js drives it: timers tracked by a pending count, the
// event loop runs until nothing is pending, then beforeExit; the exit code is what the runner set.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as nodeAssert from "node:assert";
import { inspect } from "node:util";
// @ts-expect-error: plain JS module without types (loaded into the knode isolate as-is)
import { makeNodeTest } from "../src/knode/node-test.js";

type NT = ((...a: unknown[]) => Promise<void>) & Record<string, any>;
// later/sleep are the program's setTimeout: tracked, as knode's global setTimeout is.
type Timers = { later: (fn: () => void, ms: number) => void; sleep: (ms: number) => Promise<void> };
async function runFile(body: (t: NT, tm: Timers) => unknown): Promise<{ out: string; code: number }> {
	let out = "", code = 0, pending = 0;
	const exits: (() => void)[] = [];
	const st = (fn: () => void, ms: number) => { pending++; let done = false; const h = setTimeout(() => { done = true; pending--; fn(); }, ms); return { c() { if (!done) { done = true; pending--; clearTimeout(h); } } }; };
	const nt = makeNodeTest({ write: (s: string) => { out += s; }, inspect, assert: nodeAssert, setTimeout: st, clearTimeout: (x: { c(): void } | undefined) => x?.c(), setExitCode: (c: number) => { code = c; }, onBeforeExit: (fn: () => void) => exits.push(fn), now: () => performance.now() }) as NT;
	await body(nt, { later: (fn, ms) => { st(fn, ms); }, sleep: (ms) => new Promise((res) => { st(() => res(), ms); }) });
	for (let i = 0; i < 100000; i++) { await new Promise((r) => setImmediate(r)); if (!pending) break; await new Promise((r) => setTimeout(r, 1)); }
	for (const f of exits) f();
	return { out, code };
}
const line = (out: string, k: string) => Number(new RegExp(`^ℹ ${k} (\\d+)$`, "m").exec(out)?.[1] ?? NaN);

test("sync and async tests pass: exit 0, spec lines and summary", async () => {
	const r = await runFile((t, tm) => {
		t("sync", () => { nodeAssert.equal(1, 1); });
		t.test("async", async () => { await tm.sleep(5); });
	});
	assert.equal(r.code, 0);
	assert.match(r.out, /^✔ sync \(/m);
	assert.match(r.out, /^✔ async \(/m);
	assert.deepEqual([line(r.out, "tests"), line(r.out, "pass"), line(r.out, "fail")], [2, 2, 0]);
});

test("a failing assertion fails the test and exits 1; later tests still run", async () => {
	const r = await runFile((t) => {
		t("bad", () => { nodeAssert.strictEqual(1, 2); });
		t("after", () => {});
	});
	assert.equal(r.code, 1);
	assert.match(r.out, /^✖ bad \(/m);
	assert.match(r.out, /AssertionError/);
	assert.match(r.out, /^✔ after \(/m);
	assert.match(r.out, /✖ failing tests:/);
	assert.deepEqual([line(r.out, "pass"), line(r.out, "fail")], [1, 1]);
});

test("a rejected async test (and a done(err) callback) exits 1", async () => {
	const r = await runFile((t) => { t("rej", async () => { throw new Error("boom"); }); });
	assert.equal(r.code, 1);
	assert.match(r.out, /✖ rej[\s\S]*boom/);
	const r2 = await runFile((t, tm) => { t("cb", (_ctx: unknown, done: (e?: Error) => void) => { tm.later(() => done(new Error("late")), 2); }); });
	assert.equal(r2.code, 1);
	assert.match(r2.out, /late/);
});

test("t.test subtests run nested and in order; a failed subtest fails its parent", async () => {
	const order: string[] = [];
	const r = await runFile((t, tm) => {
		t("parent", async (c: any) => {
			await c.test("a", () => { order.push("a"); });
			c.test("b", async () => { await tm.sleep(2); order.push("b"); });
			c.test("c", () => { order.push("c"); });
		});
		t("parent2", (c: any) => { c.test("bad", () => { throw new Error("sub"); }); });
	});
	assert.deepEqual(order, ["a", "b", "c"]);
	assert.match(r.out, /^ {2}✔ a \(/m);
	assert.match(r.out, /^✔ parent \(/m);
	assert.match(r.out, /^ {2}✖ bad \(/m);
	assert.match(r.out, /^✖ parent2 \([^\n]*\n {2}1 subtest failed/m);
	assert.equal(r.code, 1);
	assert.equal(line(r.out, "tests"), 6);
});

test("describe/it/suite with before/after/beforeEach/afterEach in node's order", async () => {
	const log: string[] = [];
	const r = await runFile((t) => {
		t.beforeEach(() => { log.push("root-be"); });
		t.describe("S", () => {
			t.before(() => { log.push("before"); });
			t.after(() => { log.push("after"); });
			t.beforeEach(() => { log.push("be"); });
			t.afterEach(() => { log.push("ae"); });
			t.it("x", () => { log.push("x"); });
			t.suite("inner", () => { t.it("y", (c: any) => { log.push("y"); c.assert.ok(true); }); });
		});
	});
	assert.deepEqual(log, ["before", "root-be", "be", "x", "ae", "root-be", "be", "y", "ae", "after"]);
	assert.equal(r.code, 0);
	assert.match(r.out, /^▶ S\n {2}✔ x \([^\n]*\n {2}▶ inner\n {4}✔ y \([^\n]*\n {2}✔ inner \([^\n]*\n✔ S \(/m);
	assert.deepEqual([line(r.out, "tests"), line(r.out, "suites"), line(r.out, "pass")], [2, 2, 2]);
});

test("a failing beforeEach or afterEach fails the test; a failing before fails the suite's tests", async () => {
	const r = await runFile((t) => {
		t.describe("A", () => { t.beforeEach(() => { throw new Error("hook-be"); }); t.it("x", () => {}); });
		t.describe("B", () => { t.afterEach(() => { throw new Error("hook-ae"); }); t.it("y", () => {}); });
		t.describe("C", () => { t.before(() => { throw new Error("hook-b"); }); t.it("z", () => {}); });
	});
	assert.equal(r.code, 1);
	assert.match(r.out, /hook-be/);
	assert.match(r.out, /hook-ae/);
	assert.match(r.out, /✖ z[^\n]*\n {4}before hook failed/);
	assert.equal(line(r.out, "fail"), 3);
});

test("skip and todo: not failures; t.skip() inside; skipped tests never run", async () => {
	let ran = false;
	const r = await runFile((t) => {
		t("s1", { skip: true }, () => { ran = true; });
		t.skip("s2", () => { ran = true; });
		t.it.skip("s3", () => { ran = true; });
		t.describe.skip("S", () => { t.it("in", () => { ran = true; }); });
		t("s4", (c: any) => { c.skip("later"); });
		t("td", { todo: "wip" }, () => { throw new Error("not yet"); });
		t("ok", () => {});
	});
	assert.equal(ran, false);
	assert.equal(r.code, 0);
	assert.match(r.out, /^﹣ s1 \([^\n]*# SKIP/m);
	assert.match(r.out, /^﹣ s4 \([^\n]*# SKIP later/m);
	assert.match(r.out, /^✖ td \([^\n]*# TODO/m);
	assert.deepEqual([line(r.out, "skipped"), line(r.out, "todo"), line(r.out, "pass"), line(r.out, "fail")], [4, 1, 1, 0]);
});

test("t.plan counts t.assert calls; options.timeout fails a slow test", async () => {
	const r = await runFile((t, tm) => {
		t("plan-ok", { plan: 2 }, (c: any) => { c.assert.equal(1, 1); c.assert.ok(1); });
		t("plan-bad", (c: any) => { c.plan(3); c.assert.ok(1); });
		t("slow", { timeout: 5 }, () => tm.sleep(200));
	});
	assert.equal(r.code, 1);
	assert.match(r.out, /^✔ plan-ok/m);
	assert.match(r.out, /plan expected 3 assertions but received 1/);
	assert.match(r.out, /timed out after 5ms/);
	assert.equal(line(r.out, "fail"), 2);
});

test("a test still pending when the event loop empties is cancelled: exit 1", async () => {
	const r = await runFile((t) => { t("hang", () => new Promise(() => {})); });
	assert.equal(r.code, 1);
	assert.match(r.out, /Promise resolution is still pending/);
	assert.equal(line(r.out, "cancelled"), 1);
});

test("module shape: default and named exports, test() returns a promise, mock.fn/method record and restore", async () => {
	const r = await runFile(async (t) => {
		for (const k of ["test", "it", "describe", "suite", "before", "after", "beforeEach", "afterEach", "mock", "default"]) assert.ok(t[k], k);
		assert.equal(t.default, t);
		const p = t("p", () => {});
		assert.ok(p instanceof Promise);
		const f = t.mock.fn((a: number) => a + 1);
		assert.equal(f(1), 2);
		assert.equal(f.mock.callCount(), 1);
		assert.deepEqual(f.mock.calls[0].arguments, [1]);
		const o = { m: () => "real" };
		const m = t.mock.method(o, "m", () => "fake");
		assert.equal(o.m(), "fake");
		m.mock.restore();
		assert.equal(o.m(), "real");
	});
	assert.equal(r.code, 0);
});
