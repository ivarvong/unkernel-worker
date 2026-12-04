// SPDX-License-Identifier: MIT
// node:test for knode: the runner `node file.js` gets when file.js imports node:test (test, describe/it/suite, hooks,
// t.test subtests, skip/todo, t.plan, t.assert, mock.fn/method) with node's spec-reporter lines and summary.
// Pure JS with no imports, so rt.js loads it into the dynamic worker and test/knode-test-runner.test.ts runs it in node.
// Tests run one at a time (node's default concurrency for a file). `only` is accepted and ignored (node honours it only
// with --test-only). A test still unsettled when the event loop empties is cancelled and fails the run, as in node.
// Any failed or cancelled test sets the exit code to 1 (setExitCode); an unhandled rejection is knode's own fatal (exit 1).

/** deps: write(s) to stdout; inspect(v) for errors; assert (node:assert); setTimeout/clearTimeout tracked by the event loop;
 * setExitCode(n); onBeforeExit(fn); now() in ms. */
export function makeNodeTest(deps) {
	const { write, inspect, assert, setTimeout, clearTimeout, setExitCode, onBeforeExit, now } = deps;
	const mkHooks = () => ({ before: [], after: [], beforeEach: [], afterEach: [] });
	const root = { name: "<root>", kind: "suite", parent: null, depth: -1, children: [], hooks: mkHooks(), fullName: "" };
	const counts = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
	const failures = [];
	const t0 = now();
	// The suite whose body is being evaluated (describe callbacks run at once, as in node), else the root.
	let building = root;
	let state = "idle"; // idle | scheduled | running | done
	let reported = false;
	const pad = (d) => "  ".repeat(Math.max(0, d));
	const ms = (a) => `(${(now() - a).toFixed(6).replace(/\.?0+$/, "")}ms)`;
	const errText = (e, d) => (e && typeof e === "object" ? inspect(e) : String(e)).split("\n").map((l) => pad(d + 1) + l).join("\n") + "\n";

	// test(name?, options?, fn?) in any of node's argument orders.
	function args(a, b, c) {
		let name, opts = {}, fn;
		for (const x of [a, b, c]) {
			if (typeof x === "string") name ??= x;
			else if (typeof x === "function") fn ??= x;
			else if (x && typeof x === "object") opts = x;
		}
		return { name: name ?? fn?.name ?? "<anonymous>", opts, fn };
	}
	const deferred = () => { let resolve; const p = new Promise((r) => (resolve = r)); return { p, resolve }; };
	function node(kind, parent, a, b, c, extra) {
		const { name, opts, fn } = args(a, b, c);
		const skip = extra?.skip ?? opts.skip ?? false, todo = extra?.todo ?? opts.todo ?? false;
		return { kind, name, fn: fn ?? (() => {}), noFn: fn === undefined, parent, depth: parent.depth + 1, children: [], hooks: mkHooks(), skip, todo, timeout: Number(opts.timeout ?? Infinity), plan: opts.plan ?? null, done: deferred(), fullName: parent.fullName ? `${parent.fullName} > ${name}` : name, buildErr: null, build: null };
	}
	function schedule() { if (state === "idle") { state = "scheduled"; setTimeout(() => void runRoot(), 0); } }

	function register(kind, a, b, c, extra) {
		const parent = building;
		const n = node(kind, parent, a, b, c, extra);
		parent.children.push(n);
		if (kind === "suite" && !n.skip) {
			building = n;
			try { const r = n.fn.call(undefined, suiteCtx(n)); if (r && typeof r.then === "function") n.build = Promise.resolve(r).catch((e) => { n.buildErr = e; }); }
			catch (e) { n.buildErr = e; }
			finally { building = parent; }
		}
		if (parent === root) schedule();
		return n.done.p;
	}
	const suiteCtx = (n) => ({ name: n.name, fullName: n.fullName, signal: new AbortController().signal });

	// ---- running ----
	const withTimeout = (p, n) => {
		if (!Number.isFinite(n.timeout)) return p;
		let h;
		const to = new Promise((_, rej) => { h = setTimeout(() => rej(Object.assign(new Error(`test timed out after ${n.timeout}ms`), { code: "ERR_TEST_FAILURE" })), n.timeout); });
		return Promise.race([p, to]).finally(() => clearTimeout(h));
	};
	function callFn(fn, self, ctx) {
		// A non-async function with a second parameter takes a done callback, as in node.
		if (fn.length >= 2 && fn.constructor.name !== "AsyncFunction") return new Promise((res, rej) => { try { fn.call(self, ctx, (e) => (e ? rej(e) : res())); } catch (e) { rej(e); } });
		try { return Promise.resolve(fn.call(self, ctx)); } catch (e) { return Promise.reject(e); }
	}
	const ancestors = (n) => { const a = []; for (let p = n.parent; p; p = p.parent) a.unshift(p); return a; };
	async function runHooks(list, ctx) { for (const h of list) await callFn(h, undefined, ctx); }
	async function runChildren(n, ctx) {
		let failed = 0;
		if (!n.children.length) return 0;
		let beforeErr = null;
		try { await runHooks(n.hooks.before, ctx); } catch (e) { beforeErr = e; }
		for (let i = 0; i < n.children.length; i++) { const r = await runNode(n.children[i], beforeErr); if (r === "fail") failed++; }
		try { await runHooks(n.hooks.after, ctx); } catch (e) { failed++; report(n, "fail", now(), e, "after hook failed"); }
		return failed;
	}
	function report(n, kind, start, err, why) {
		const d = n.depth;
		if (kind === "skip") write(`${pad(d)}﹣ ${n.name} ${ms(start)} # SKIP${typeof n.skip === "string" ? " " + n.skip : ""}\n`);
		else if (kind === "pass") write(`${pad(d)}✔ ${n.name} ${ms(start)}${n.todo ? ` # TODO${typeof n.todo === "string" ? " " + n.todo : ""}` : ""}\n`);
		else {
			write(`${pad(d)}✖ ${n.name} ${ms(start)}${n.todo ? " # TODO" : ""}\n`);
			const text = (why ? pad(d + 1) + why + "\n" : "") + (err === undefined ? "" : errText(err, d));
			write(text);
			if (!n.todo) failures.push({ name: n.fullName, text });
		}
	}
	/** Runs a test or suite; resolves "pass" | "fail" | "skip" (never rejects). */
	async function runNode(n, inheritedErr) {
		const start = now();
		const fin = (k, err, why) => {
			if (n.kind === "suite") counts.suites++; else counts.tests++;
			if (k === "skip") counts.skipped += n.kind === "suite" ? 0 : 1;
			else if (n.todo) counts.todo += n.kind === "suite" ? 0 : 1;
			else if (k === "pass") counts.pass += n.kind === "suite" ? 0 : 1;
			else if (k === "cancel") counts.cancelled++;
			else counts.fail += n.kind === "suite" ? 0 : 1;
			report(n, k === "cancel" ? "fail" : k, start, err, why);
			n.done.resolve();
			return k === "skip" || (n.todo && k !== "cancel") ? (k === "skip" ? "skip" : "pass") : k === "pass" ? "pass" : "fail";
		};
		if (n.skip) return fin("skip");
		if (inheritedErr !== null && inheritedErr !== undefined) return fin("fail", inheritedErr, "before hook failed");
		if (n.kind === "suite") {
			write(`${pad(n.depth)}▶ ${n.name}\n`);
			if (n.build) await n.build;
			if (n.buildErr) return fin("fail", n.buildErr);
			const failed = await runChildren(n, suiteCtx(n));
			return failed ? fin("fail", undefined, `${failed} subtest${failed > 1 ? "s" : ""} failed`) : fin("pass");
		}
		const ctx = new TestContext(n);
		const chain = ancestors(n);
		let err, why;
		try {
			for (const a of chain) await runHooks(a.hooks.beforeEach, ctx);
			await withTimeout(callFn(n.fn, ctx, ctx), n);
		} catch (e) { err = e ?? new Error("test failed with " + String(e)); }
		// Subtests queued with t.test run after the body (and any the body did not await), in order.
		let subFail = 0;
		for (;;) { const c = ctx._chain; await c; if (c === ctx._chain) break; }
		subFail = ctx._failed;
		try { for (const a of chain.slice().reverse()) await runHooks(a.hooks.afterEach, ctx); } catch (e) { err ??= e; }
		if (err === undefined && ctx._skip !== null) { n.skip = ctx._skip; return fin("skip"); }
		if (ctx._todo !== null) n.todo = ctx._todo;
		if (err === undefined && n.plan !== null && ctx._asserts !== n.plan) err = new Error(`plan expected ${n.plan} assertions but received ${ctx._asserts}`);
		if (err === undefined && subFail) why = `${subFail} subtest${subFail > 1 ? "s" : ""} failed`;
		return err === undefined && !subFail ? fin("pass") : fin("fail", err, why);
	}
	class TestContext {
		constructor(n) {
			this._n = n; this._chain = Promise.resolve(); this._failed = 0; this._skip = null; this._todo = null; this._asserts = 0;
			this.name = n.name; this.fullName = n.fullName; this.signal = new AbortController().signal; this.mock = mock;
			const self = this;
			this.assert = {};
			for (const k of Object.keys(assert)) if (typeof assert[k] === "function") this.assert[k] = function (...a) { self._asserts++; return assert[k].apply(this, a); };
		}
		test(a, b, c) {
			const sub = node("test", this._n, a, b, c);
			this._n.children.push(sub);
			const p = this._chain.then(() => runNode(sub, null)).then((r) => { if (r === "fail") this._failed++; });
			this._chain = p;
			return p.then(() => undefined);
		}
		skip(msg) { this._skip = msg ?? true; }
		todo(msg) { this._todo = msg ?? true; }
		plan(n) { this._n.plan = n; }
		diagnostic(msg) { write(`${pad(this._n.depth + 1)}ℹ ${msg}\n`); }
		runOnly() {}
		before(fn) { this._n.hooks.before.push(fn); }
		after(fn) { this._n.hooks.after.push(fn); }
		beforeEach(fn) { this._n.hooks.beforeEach.push(fn); }
		afterEach(fn) { this._n.hooks.afterEach.push(fn); }
	}
	// The root runs its tests from where it stopped: a test registered after the last one finished (from a timer) runs next.
	let rootNext = 0, rootBefore = null, rootStarted = false;
	async function runRoot() {
		state = "running";
		const ctx = suiteCtx(root);
		if (!rootStarted) { rootStarted = true; try { await runHooks(root.hooks.before, ctx); } catch (e) { rootBefore = e; } }
		while (rootNext < root.children.length) await runNode(root.children[rootNext++], rootBefore);
		try { await runHooks(root.hooks.after, ctx); } catch (e) { counts.fail++; report(root, "fail", now(), e, "after hook failed"); }
		state = "idle";
		reported = false;
		summary();
	}
	function summary() {
		if (reported) return;
		reported = true;
		if (failures.length) { write(`\n✖ failing tests:\n\n`); for (const f of failures) write(`✖ ${f.name}\n${f.text}`); }
		const d = (now() - t0).toFixed(6).replace(/\.?0+$/, "");
		write(`ℹ tests ${counts.tests}\nℹ suites ${counts.suites}\nℹ pass ${counts.pass}\nℹ fail ${counts.fail}\nℹ cancelled ${counts.cancelled}\nℹ skipped ${counts.skipped}\nℹ todo ${counts.todo}\nℹ duration_ms ${d}\n`);
		if (counts.fail || counts.cancelled) setExitCode(1);
	}
	onBeforeExit(() => {
		if (state === "idle") return;
		{
			// The loop emptied with a test still waiting on a promise nothing can settle: node cancels it and fails.
			counts.cancelled++;
			failures.push({ name: "<pending>", text: "  Promise resolution is still pending but the event loop has already resolved\n" });
			write(`✖ Promise resolution is still pending but the event loop has already resolved\n`);
		}
		reported = false; summary();
	});

	// ---- mock.fn / mock.method ----
	const restores = new Set();
	function mockFn(original = function () {}, impl = original, opts = {}) {
		let cur = impl; const once = new Map(); const calls = []; let n = 0;
		const ctl = {
			calls, callCount: () => calls.length, mockImplementation(f) { cur = f; }, mockImplementationOnce(f, at) { once.set(at ?? n, f); },
			resetCalls() { calls.length = 0; }, restore() { cur = original; }, get times() { return opts.times; },
		};
		const f = function (...a) {
			const use = once.get(n) ?? cur; once.delete(n); n++;
			const rec = { arguments: a, this: this, result: undefined, error: undefined, target: new.target };
			calls.push(rec);
			try { rec.result = new.target ? Reflect.construct(use, a, new.target) : use.apply(this, a); return rec.result; } catch (e) { rec.error = e; throw e; }
		};
		Object.defineProperty(f, "mock", { value: ctl });
		Object.defineProperty(f, "name", { value: original.name || "mock" });
		return f;
	}
	const mock = {
		fn: (o, i, opts) => mockFn(o, i, opts),
		method(obj, name, impl, opts) {
			const desc = Object.getOwnPropertyDescriptor(obj, name) ?? { value: obj[name], writable: true, configurable: true };
			const orig = obj[name];
			const f = mockFn(orig, typeof impl === "function" ? impl : orig, opts);
			Object.defineProperty(obj, name, { value: f, writable: true, configurable: true, enumerable: desc.enumerable ?? true });
			const restore = () => Object.defineProperty(obj, name, desc);
			const r0 = f.mock.restore; f.mock.restore = () => { r0(); restore(); restores.delete(restore); };
			restores.add(restore);
			return f;
		},
		restoreAll() { for (const r of restores) r(); restores.clear(); },
		reset() { mock.restoreAll(); },
	};

	// ---- exports ----
	const variants = (kind) => {
		const f = (a, b, c) => register(kind, a, b, c);
		f.skip = (a, b, c) => register(kind, a, b, c, { skip: true });
		f.todo = (a, b, c) => register(kind, a, b, c, { todo: true });
		f.only = (a, b, c) => register(kind, a, b, c);
		return f;
	};
	const test = variants("test");
	const describe = variants("suite");
	const hook = (k) => (fn) => { building.hooks[k].push(fn); };
	Object.assign(test, { test, it: test, describe, suite: describe, before: hook("before"), after: hook("after"), beforeEach: hook("beforeEach"), afterEach: hook("afterEach"), mock });
	test.default = test;
	return test;
}
