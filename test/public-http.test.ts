// node --test test/  (Node >= 23.6 strips the types)
import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheControl, checkDeclaredBody, matchPublic, publicPath, publicPolicy, publicResponse, sanitizeHeaders, FASTAPI_PUBLIC } from "../src/public-http.ts";

const allowed = (m: string, p: string) => matchPublic(FASTAPI_PUBLIC, m, publicPath(p))?.cache;

test("only fastapi is public", () => {
	assert.ok(publicPolicy("fastapi"));
	for (const vm of ["fastapi-enam", "redis96", "constructor", "__proto__", "toString", ""]) assert.equal(publicPolicy(vm), undefined, vm);
});

test("allowlist: method and path", () => {
	for (const [m, p] of [["GET", "/"], ["HEAD", "/"], ["GET", "/health"], ["GET", "/items"], ["GET", "/items/1"], ["GET", "/items/123456789012345678"], ["GET", "/docs"], ["GET", "/redoc"], ["GET", "/openapi.json"], ["POST", "/items"]] as const)
		assert.ok(allowed(m, p), `${m} ${p}`);
	for (const [m, p] of [["POST", "/health"], ["PUT", "/items"], ["DELETE", "/items/1"], ["GET", "/items/abc"], ["GET", "/items/1234567890123456789"], ["GET", "/items/1/"], ["GET", "/_sys/stats"], ["GET", "/health/"], ["GET", "//health"], ["GET", "/openapiXjson"], ["POST", "/items/1"], ["get", "/health"]] as const)
		assert.equal(allowed(m, p), undefined, `${m} ${p}`);
});

test("cache class per route", () => {
	assert.equal(allowed("GET", "/docs"), "static");
	assert.equal(allowed("GET", "/openapi.json"), "static");
	assert.equal(allowed("GET", "/health"), "data");
	assert.equal(allowed("GET", "/items"), "data");
	assert.equal(allowed("HEAD", "/items/7"), "data");
	assert.equal(allowed("GET", "/"), "none");
	assert.equal(allowed("GET", "/redoc"), "none");
	assert.equal(allowed("POST", "/items"), "none");
});

test("cache-control: 2xx by class, errors never stored", () => {
	assert.equal(cacheControl("static", 200), "public, max-age=300");
	assert.equal(cacheControl("data", 201), "public, max-age=0, must-revalidate");
	assert.equal(cacheControl("none", 200), "no-store");
	for (const st of [101, 304, 401, 404, 422, 500, 503]) for (const c of ["static", "data", "none"] as const) assert.equal(cacheControl(c, st), "no-store", `${c} ${st}`);
});

test("sanitize: credentials, cookies, trace context and x-uk-* dropped; the rest kept", () => {
	const h = sanitizeHeaders(new Headers({ authorization: "Bearer x", cookie: "ukv=k", traceparent: "00-a-b-01", tracestate: "s", "x-uk-colo": "EWR", "X-UK-Trace": "1", "x-uk-": "", accept: "application/json", "content-type": "application/json", "x-ukx": "keep" }));
	assert.deepEqual([...h.keys()].sort(), ["accept", "content-type", "x-ukx"]);
});

test("declared body: required and capped", () => {
	assert.deepEqual(checkDeclaredBody(null, 4096), { ok: false, status: 411, message: "content-length required\n" });
	assert.equal(checkDeclaredBody("4097", 4096).ok, false);
	assert.equal(checkDeclaredBody("abc", 4096).ok, false);
	assert.equal(checkDeclaredBody("4096", 4096).ok, true);
	assert.equal(checkDeclaredBody("0", 4096).ok, true);
});

test("publicResponse: errors pass through with status and body, never cached", async () => {
	const r = publicResponse(new Response('{"detail":"Item not found"}', { status: 404, headers: { "content-type": "application/json", "set-cookie": "a=b", "cache-control": "public, max-age=99" } }), "data");
	assert.equal(r.status, 404);
	assert.equal(await r.text(), '{"detail":"Item not found"}');
	assert.equal(r.headers.get("cache-control"), "no-store");
	assert.equal(r.headers.get("set-cookie"), null);
	assert.equal(r.headers.get("content-type"), "application/json");
	assert.equal(r.headers.get("x-cache"), "MISS");
	const ok = publicResponse(new Response("{}", { status: 200, headers: { "x-trace-url": "t" } }), "static");
	assert.equal(ok.headers.get("cache-control"), "public, max-age=300");
	assert.equal(ok.headers.get("x-trace-url"), "t");
});

test("every internal header is in the namespace the sanitizer drops", async () => {
	const { UK, UK_PREFIX } = await import("../src/headers.ts");
	const h = sanitizeHeaders(new Headers(Object.values(UK).map((k) => [k, "1"] as [string, string])));
	assert.deepEqual([...h.keys()], []);
	for (const k of Object.values(UK)) assert.ok(k.startsWith(UK_PREFIX), k);
});
