// SPDX-License-Identifier: MIT
// otlp-recv.mjs <port> <out.jsonl>: a tiny OTLP/HTTP JSON receiver (POST /v1/traces) that checks each
// ExportTraceServiceRequest against the OTLP proto3 JSON mapping (opentelemetry-proto trace/v1, common/v1,
// resource/v1): known fields only, ids as lowercase hex of the right length and not all zero, int64/uint64 as
// decimal strings, enums as numbers in range, end >= start. 200 if valid (and the request is appended to
// out.jsonl), 400 with the errors otherwise. GET /stats: counts; GET /trace/<id>: that trace's spans.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const [port = "24318", out = "otlp.jsonl"] = process.argv.slice(2);
const st = { requests: 0, valid: 0, invalid: 0, spans: 0, traces: new Set(), errors: [] };
const byTrace = new Map();
const only = (o, keys, path, err) => { if (o === null || typeof o !== "object" || Array.isArray(o)) return err.push(`${path}: not an object`), false; for (const k of Object.keys(o)) if (!keys.includes(k)) err.push(`${path}.${k}: unknown field`); return true; };
const hexId = (v, n, path, err, optional = false) => { if (optional && (v === undefined || v === "")) return; if (typeof v !== "string" || !new RegExp(`^[0-9a-f]{${n}}$`).test(v)) err.push(`${path}: not ${n} lowercase hex`); else if (/^0+$/.test(v)) err.push(`${path}: all zero`); };
const u64 = (v, path, err) => { if (typeof v !== "string" || !/^\d{1,20}$/.test(v) || BigInt(v) > 18446744073709551615n) err.push(`${path}: not a uint64 decimal string`); };
function anyValue(v, path, err, depth = 0) {
	if (!only(v, ["stringValue", "boolValue", "intValue", "doubleValue", "arrayValue", "kvlistValue", "bytesValue"], path, err)) return;
	const ks = Object.keys(v);
	if (ks.length !== 1) return err.push(`${path}: exactly one value field, got ${ks.length}`);
	const [k] = ks, x = v[k];
	if (k === "stringValue" && typeof x !== "string") err.push(`${path}.stringValue: not a string`);
	if (k === "boolValue" && typeof x !== "boolean") err.push(`${path}.boolValue: not a boolean`);
	if (k === "intValue" && !(typeof x === "string" && /^-?\d{1,19}$/.test(x)) && !Number.isInteger(x)) err.push(`${path}.intValue: not an int64`);
	if (k === "doubleValue" && typeof x !== "number") err.push(`${path}.doubleValue: not a number`);
	if (k === "arrayValue" && depth < 8) { only(x, ["values"], path, err); (x.values ?? []).forEach((y, i) => anyValue(y, `${path}.values[${i}]`, err, depth + 1)); }
	if (k === "kvlistValue" && depth < 8) { only(x, ["values"], path, err); attrs(x.values ?? [], `${path}.values`, err, depth + 1); }
}
function attrs(a, path, err, depth = 0) {
	if (!Array.isArray(a)) return err.push(`${path}: not an array`);
	const seen = new Set();
	a.forEach((kv, i) => { if (!only(kv, ["key", "value"], `${path}[${i}]`, err)) return; if (typeof kv.key !== "string" || !kv.key) err.push(`${path}[${i}].key: empty`); if (seen.has(kv.key)) err.push(`${path}[${i}].key: duplicate ${kv.key}`); seen.add(kv.key); anyValue(kv.value, `${path}[${i}].value`, err, depth); });
}
function check(req) {
	const err = [];
	if (!only(req, ["resourceSpans"], "$", err)) return err;
	if (!Array.isArray(req.resourceSpans)) return ["$.resourceSpans: not an array"];
	req.resourceSpans.forEach((rs, i) => {
		const p = `$.resourceSpans[${i}]`;
		if (!only(rs, ["resource", "scopeSpans", "schemaUrl"], p, err)) return;
		if (rs.resource) { only(rs.resource, ["attributes", "droppedAttributesCount"], `${p}.resource`, err); attrs(rs.resource.attributes ?? [], `${p}.resource.attributes`, err); if (!(rs.resource.attributes ?? []).some((a) => a.key === "service.name")) err.push(`${p}.resource: no service.name`); }
		(rs.scopeSpans ?? []).forEach((ss, j) => {
			const q = `${p}.scopeSpans[${j}]`;
			if (!only(ss, ["scope", "spans", "schemaUrl"], q, err)) return;
			if (ss.scope) only(ss.scope, ["name", "version", "attributes", "droppedAttributesCount"], `${q}.scope`, err);
			(ss.spans ?? []).forEach((s, k) => {
				const r = `${q}.spans[${k}]`;
				if (!only(s, ["traceId", "spanId", "traceState", "parentSpanId", "flags", "name", "kind", "startTimeUnixNano", "endTimeUnixNano", "attributes", "droppedAttributesCount", "events", "droppedEventsCount", "links", "droppedLinksCount", "status"], r, err)) return;
				hexId(s.traceId, 32, `${r}.traceId`, err); hexId(s.spanId, 16, `${r}.spanId`, err); hexId(s.parentSpanId, 16, `${r}.parentSpanId`, err, true);
				if (typeof s.name !== "string" || !s.name) err.push(`${r}.name: empty`);
				if (s.kind !== undefined && !(Number.isInteger(s.kind) && s.kind >= 0 && s.kind <= 5)) err.push(`${r}.kind: not 0..5`);
				u64(s.startTimeUnixNano, `${r}.startTimeUnixNano`, err); u64(s.endTimeUnixNano, `${r}.endTimeUnixNano`, err);
				try { if (BigInt(s.endTimeUnixNano) < BigInt(s.startTimeUnixNano)) err.push(`${r}: end before start`); } catch { /* reported */ }
				attrs(s.attributes ?? [], `${r}.attributes`, err);
				if (s.status !== undefined && only(s.status, ["code", "message"], `${r}.status`, err) && !(s.status.code === undefined || [0, 1, 2].includes(s.status.code))) err.push(`${r}.status.code: not 0..2`);
			});
		});
	});
	return err;
}
createServer((q, res) => {
	if (q.method === "GET" && q.url === "/stats") return res.end(JSON.stringify({ ...st, traces: st.traces.size, errors: st.errors.slice(-5) }));
	const tm = /^\/trace\/([0-9a-f]{32})$/.exec(q.url ?? "");
	if (q.method === "GET" && tm) return res.end(JSON.stringify(byTrace.get(tm[1]) ?? []));
	if (q.method !== "POST" || q.url !== "/v1/traces") { res.statusCode = 404; return res.end(); }
	let body = "";
	q.on("data", (d) => body += d).on("end", () => {
		st.requests++;
		let req; try { req = JSON.parse(body); } catch { st.invalid++; res.statusCode = 400; return res.end('{"error":"bad json"}'); }
		const err = q.headers["content-type"]?.startsWith("application/json") ? check(req) : ["content-type is not application/json"];
		if (err.length) { st.invalid++; st.errors.push(...err.slice(0, 5)); res.statusCode = 400; return res.end(JSON.stringify({ errors: err.slice(0, 20) })); }
		st.valid++;
		for (const rs of req.resourceSpans) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) {
			st.spans++; st.traces.add(s.traceId);
			const svc = rs.resource.attributes.find((a) => a.key === "service.name")?.value.stringValue;
			if (byTrace.size < 5000) (byTrace.get(s.traceId) ?? byTrace.set(s.traceId, []).get(s.traceId)).push({ ...s, service: svc });
		}
		appendFileSync(out, JSON.stringify({ headers: { "x-kotel-test": q.headers["x-kotel-test"] }, req }) + "\n");
		res.setHeader("content-type", "application/json"); res.end("{}");
	});
}).listen(Number(port), "127.0.0.1", () => console.log(`otlp-recv on 127.0.0.1:${port}`));
