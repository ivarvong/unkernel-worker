import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBench, parseWebAdmin, vmId, WEB_PATH, type VmId } from "../src/web-admin.ts";

const vm = (s: string) => vmId(s) as VmId;

test("vm ids", () => {
	assert.equal(vmId("fastapi"), "fastapi");
	for (const s of ["", "a/b", "a.b", "x".repeat(65)]) assert.equal(vmId(s), undefined, s);
});

test("path", () => {
	assert.deepEqual(WEB_PATH.exec("/vm/fastapi/web")?.slice(1), ["fastapi", undefined]);
	assert.deepEqual(WEB_PATH.exec("/vm/fastapi/web/bench")?.slice(1), ["fastapi", "bench"]);
	assert.equal(WEB_PATH.exec("/vm/fastapi/web/"), null);
});

test("ops and methods", () => {
	const p = (m: string, sub: string | undefined, b?: unknown) => parseWebAdmin(vm("fastapi"), m, sub, b);
	assert.deepEqual(p("GET", undefined), { ok: true, value: { op: "stats" } });
	assert.deepEqual(p("GET", "traces"), { ok: true, value: { op: "traces" } });
	assert.deepEqual(p("POST", "telemetry", { on: true }), { ok: true, value: { op: "telemetry", on: true } });
	assert.deepEqual(p("POST", "telemetry", { on: "yes" }), { ok: true, value: { op: "telemetry", on: false } });
	assert.deepEqual(p("POST", "snapshot"), { ok: true, value: { op: "snapshot", hold: "continue" } });
	assert.deepEqual(p("POST", "snapshot", { hold: "stop" }), { ok: true, value: { op: "snapshot", hold: "stop" } });
	assert.deepEqual(p("POST", "stop"), { ok: true, value: { op: "stop" } });
	for (const [m, sub] of [["GET", "stop"], ["GET", "bench"], ["POST", "traces"], ["POST", undefined], ["GET", "restore"]] as const) assert.equal((p(m, sub) as { status?: number }).status, 405, `${m} ${sub}`);
	for (const sub of ["where", "export", "import", "defer", "bridge"]) assert.equal((p("POST", sub) as { status?: number }).status, 404, sub);
});

test("destroy: never a public vm, and the body repeats the id", () => {
	assert.equal((parseWebAdmin(vm("fastapi"), "DELETE", undefined, { confirm: "fastapi" }) as { status?: number }).status, 400);
	assert.equal((parseWebAdmin(vm("fastapi-enam"), "DELETE", undefined, {}) as { status?: number }).status, 400);
	assert.equal((parseWebAdmin(vm("fastapi-enam"), "DELETE", undefined, { confirm: "fastapi" }) as { status?: number }).status, 400);
	assert.deepEqual(parseWebAdmin(vm("fastapi-enam"), "DELETE", undefined, { confirm: "fastapi-enam" }), { ok: true, value: { op: "destroy" } });
});

test("bench spec", () => {
	assert.deepEqual(parseBench(undefined), { ok: true, value: { mode: "load", case: "health", c: 1, n: 50 } });
	assert.deepEqual(parseBench({ kind: "post", c: 99, n: 1000 }), { ok: true, value: { mode: "load", case: "post", c: 16, n: 300 } });
	assert.deepEqual(parseBench({ kind: "get", idleMs: 6000, n: 3 }), { ok: true, value: { mode: "idle", case: "get", n: 3, idleMs: 6000 } });
	assert.equal(parseBench({ kind: "post", idleMs: 1 }).ok, false);
	assert.equal(parseBench({ kind: "delete" }).ok, false);
	assert.deepEqual(parseBench({ c: -3, n: "x" }), { ok: true, value: { mode: "load", case: "health", c: 1, n: 50 } });
});
