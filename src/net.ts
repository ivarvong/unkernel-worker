// SPDX-License-Identifier: MIT
// The guest's network on Workers: TCP through cloudflare:sockets connect(),
// DNS over HTTPS. No UDP (the SDK answers DHCP and DNS itself).
import { connect } from "cloudflare:sockets";
import { LLM_AI_MODEL, aiCompletion, aiModels, aiRequest, aiStream, isEffort, type AiBinding, type AiModeConfig, type AiRequest, type LlmLedger } from "./llm-ai.ts";
import { chunkKind, type Trace } from "./trace.ts";
import type { NetBackend, NetConnection, NetConnectionEvents } from "../unkernel/js/core/net.ts";

const DOH = "https://cloudflare-dns.com/dns-query";

/**
 * connect() cannot reach Cloudflare-proxied addresses (npm's registry, the Cloudflare API,
 * workers.dev). The guest reaches those through this gateway instead: plain HTTP/1.1 at
 * GATEWAY:80, "GET /https/<host>/<path>" is relayed with fetch() to https://<host>/<path>,
 * for the hosts in gatewayAllows() only. TLS ends at the Worker. One request per connection.
 */
export const GATEWAY = "192.0.2.80";
const GATEWAY_HEAD_MAX = 64 * 1024;
/** Request body held in memory (it used to be 64 MiB, and chunked bodies had no cap: 32 MiB took the host to +2.3 GB). */
const GATEWAY_BODY_MAX = 8 << 20;
/** TCP connections (gateway included) and DNS lookups in flight per VM. */
const MAX_CONNS = 64, MAX_LOOKUPS = 16, LOG_MAX = 200;

/**
 * What the guest may reach. `open` is the old behaviour (any address connect() takes; the gateway's
 * npm, api.cloudflare.com and *.workers.dev), for trusted operator VMs only. Otherwise `hosts` is the
 * allowlist for DNS, for raw TCP (only to addresses a lookup of an allowed name returned, on `ports`)
 * and for the gateway. A name ".x.y" allows every subdomain of x.y.
 */
export interface EgressPolicy { open: boolean; hosts: string[]; ports: number[] }

/** For CI jobs that run untrusted code: a checkout, npm and Alpine packages, nothing else. */
export const STRICT_EGRESS: EgressPolicy = {
	open: false,
	hosts: ["registry.npmjs.org", "github.com", "codeload.github.com", "objects.githubusercontent.com", "dl-cdn.alpinelinux.org",
		// The guest's stock `node` shim (usr/lib/kw/bin/node): musl builds, and glibc builds on Debian. Static download hosts.
		"unofficial-builds.nodejs.org", "nodejs.org"],
	ports: [80, 443],
};

/** EGRESS env var: unset = STRICT_EGRESS, "open" = unrestricted, else "host,host,.suffix[;port,port]". */
export function egressPolicy(v: string | undefined): EgressPolicy {
	if (!v) return STRICT_EGRESS;
	if (v.trim() === "open") return { open: true, hosts: [], ports: [] };
	const [h = "", p = ""] = v.split(";");
	const ports = p.split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
	return { open: false, hosts: h.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean), ports: ports.length ? ports : STRICT_EGRESS.ports };
}

function hostAllowed(host: string, p: EgressPolicy): boolean {
	host = host.toLowerCase().replace(/\.$/, "");
	return p.hosts.some((h) => (h.startsWith(".") ? host.endsWith(h) && host.length > h.length : host === h));
}

export function gatewayAllows(host: string, p: EgressPolicy = STRICT_EGRESS): boolean {
	if (p.open) return host === "registry.npmjs.org" || host === "api.cloudflare.com" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.workers\.dev$/.test(host);
	return hostAllowed(host, p);
}

/** Addresses no guest reaches even under an open policy: private, loopback, link-local (metadata), CGNAT, reserved. */
export function privateAddress(ip: string): boolean {
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
	if (!m) return true; // names and IPv6 literals: only via a lookup, which returns dotted quads
	const [a, b] = [Number(m[1]), Number(m[2])];
	return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
		|| (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}

const HOP = new Set(["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "content-length", "te", "trailer", "upgrade", "expect"]);

/** What a gateway handler gets: write to the guest, reply with a short status and close, close, and the closed state. */
interface GatewayIo { send(bytes: Uint8Array): Promise<void>; reply(status: number, text: string): Promise<void>; finish(err: Error | null): void; closed(): boolean }
type GatewayHandler = (lines: string[], body: Uint8Array, io: GatewayIo) => Promise<void>;

/** Host-side dependency trees (src/ci-server/run.ts DepCache): GET http://GATEWAY/ukdeps/<64 hex> streams the
 * deterministic node_modules tar for that key from the DepCache entrypoint (Workers Caching, then R2). Content
 * addressed and read-only; null (the route answers 404) when the VM has no DepCache. */
export type DepsFetcher = { fetch(req: string): Promise<Response> };
const DEPS_PATH = /^\/ukdeps\/([0-9a-f]{64})$/;

function gateway(ev: NetConnectionEvents, log: (m: string) => void, policy: EgressPolicy, onEnd: () => void, deps: DepsFetcher | null): NetConnection {
	return httpServer(ev, log, onEnd, (lines, body, io) => {
		const [method = "", target = ""] = lines[0]!.split(" ");
		const d = DEPS_PATH.exec(target);
		return d ? handleDeps(method, d[1]!, io, log, deps) : handleHttps(lines, body, io, log, policy);
	});
}

async function handleDeps(method: string, key: string, { send, reply, finish, closed }: GatewayIo, log: (m: string) => void, deps: DepsFetcher | null): Promise<void> {
	if (method !== "GET") return reply(405, "gateway: only GET");
	if (!deps) return reply(404, "gateway: no DepCache");
	const t = Date.now();
	const r = await deps.fetch(`https://deps/deps/${key}`);
	log(`[gw] deps ${key.slice(0, 12)} -> ${r.status} ${(r.headers.get("cf-cache-status") ?? "-").toUpperCase()} ${Date.now() - t}ms`);
	if (!r.ok || !r.body) { await r.body?.cancel(); return reply(r.status === 404 ? 404 : 502, "gateway: deps not available"); }
	const len = r.headers.get("content-length");
	await send(new TextEncoder().encode(`HTTP/1.1 200 OK\r\ncontent-type: application/x-tar\r\n${len ? `content-length: ${len}\r\n` : ""}connection: close\r\n\r\n`));
	const rd = r.body.getReader();
	for (;;) {
		const { done: d, value } = await rd.read();
		if (d || closed()) break;
		await send(value);
	}
	if (closed()) void rd.cancel().catch(() => {});
	finish(null);
}

/** One HTTP/1.1 request per connection, read whole (head and body capped), then `handler`. */
function httpServer(ev: NetConnectionEvents, log: (m: string) => void, onEnd: () => void, handler: GatewayHandler): NetConnection {
	let closed = false, paused = false, done = false;
	let wake: (() => void) | undefined;
	// The request so far: `buf` grows by doubling (it used to be copied whole on every segment), never past the cap.
	let buf = new Uint8Array(4096), len = 0, he = -1, scanned = 0;
	const enc = new TextEncoder();
	const finish = (err: Error | null) => { if (closed) return; closed = true; buf = new Uint8Array(0); wake?.(); onEnd(); ev.onClose(err); };
	const send = async (bytes: Uint8Array) => {
		while (paused && !closed) await new Promise<void>((r) => { wake = r; });
		if (!closed) ev.onData(bytes);
	};
	const reply = async (status: number, text: string) => {
		await send(enc.encode(`HTTP/1.1 ${status} ${text}\r\ncontent-type: text/plain\r\ncontent-length: ${text.length + 1}\r\nconnection: close\r\n\r\n${text}\n`));
		finish(null);
	};
	/** The whole request once it has arrived: [head lines, body], or undefined for "need more". */
	const parse = (): [string[], Uint8Array] | undefined => {
		const data = buf.subarray(0, len);
		if (he < 0) {
			for (let i = Math.max(0, scanned - 3); i + 3 < len; i++) if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) { he = i; break; }
			scanned = len;
			if (he < 0) { if (len > GATEWAY_HEAD_MAX) throw new Error("431"); return undefined; }
		}
		const buf_ = buf; buf = data; // the code below reads `buf` as the bytes received
		try { return parseHead(); } finally { buf = buf_; }
	};
	const parseHead = (): [string[], Uint8Array] | undefined => {
		const lines = new TextDecoder().decode(buf.subarray(0, he)).split("\r\n");
		const hv = (n: string) => lines.slice(1).find((l) => l.toLowerCase().startsWith(n + ":"))?.slice(n.length + 1).trim();
		let p = he + 4;
		if (/chunked/i.test(hv("transfer-encoding") ?? "")) {
			const parts: Uint8Array[] = [];
			let body = 0;
			for (;;) {
				let le = -1;
				for (let i = p; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) { le = i; break; }
				if (le < 0) return undefined;
				const n = parseInt(new TextDecoder().decode(buf.subarray(p, le)), 16);
				if (!(n >= 0)) throw new Error("400");
				if (n === 0) { if (buf.length < le + 4) return undefined; break; }
				if (buf.length < le + 2 + n + 2) return undefined;
				if ((body += n) > GATEWAY_BODY_MAX) throw new Error("413");
				parts.push(buf.subarray(le + 2, le + 2 + n));
				p = le + 2 + n + 2;
			}
			const out = new Uint8Array(body);
			let o = 0;
			for (const x of parts) { out.set(x, o); o += x.length; }
			return [lines, out];
		}
		const n = Number(hv("content-length") ?? 0);
		if (!(n >= 0) || n > GATEWAY_BODY_MAX) throw new Error("413");
		return buf.length < p + n ? undefined : [lines, buf.subarray(p, p + n)];
	};
	const io: GatewayIo = { send, reply, finish, closed: () => closed };
	const handle = (lines: string[], body: Uint8Array) => handler(lines, body, io);
	queueMicrotask(() => ev.onConnect());
	return {
		write(data) {
			if (closed || done) return;
			if (len + data.length > GATEWAY_HEAD_MAX + GATEWAY_BODY_MAX + 64 * 1024) { done = true; void reply(413, "gateway: request too large"); return; }
			if (len + data.length > buf.length) {
				const nb = new Uint8Array(Math.min(GATEWAY_HEAD_MAX + GATEWAY_BODY_MAX + 64 * 1024, Math.max(buf.length * 2, len + data.length)));
				nb.set(buf.subarray(0, len)); buf = nb;
			}
			buf.set(data, len); len += data.length;
			let req: [string[], Uint8Array] | undefined;
			try { req = parse(); } catch (e) { done = true; void reply(Number((e as Error).message) || 400, "gateway: bad request"); return; }
			if (!req) return;
			done = true;
			void handle(...req).catch((e) => { log(`[gw] ${e}`); return reply(502, "gateway: upstream request failed"); });
		},
		end() { if (!done) { done = true; void reply(400, "gateway: incomplete request"); } },
		destroy() { if (!closed) onEnd(); closed = true; buf = new Uint8Array(0); wake?.(); },
		pause() { paused = true; },
		resume() { paused = false; const f = wake; wake = undefined; f?.(); },
		// 0, not `len`: the whole request is needed before fetch(), so a closing window would deadlock any body over
		// RCVBUF (seen: a 32 MiB upload hung). Memory is bounded by the cap in write() instead.
		get buffered() { return 0; },
	};
}

async function handleHttps(lines: string[], body: Uint8Array, { send, reply, finish, closed }: GatewayIo, log: (m: string) => void, policy: EgressPolicy): Promise<void> {
		const enc = new TextEncoder();
		const [method = "", target = ""] = lines[0]!.split(" ");
		const m = /^\/https\/([a-z0-9.-]+)(\/.*)?$/.exec(target);
		// Under a strict policy the gateway only reads (npm ci, git over HTTPS): no publish, no POSTing data out.
		if (!policy.open && method !== "GET" && method !== "HEAD") { log(`[gw] refused ${method} ${target.slice(0, 120).split("?")[0]}`); return reply(405, "gateway: only GET and HEAD"); }
		if (!m || !gatewayAllows(m[1]!, policy)) { log(`[gw] refused ${method} ${target.slice(0, 120).split("?")[0]}`); return reply(403, "gateway: host not allowed"); }
		const headers = new Headers();
		for (const l of lines.slice(1)) {
			const i = l.indexOf(":");
			const k = l.slice(0, i).trim().toLowerCase();
			if (i > 0 && !HOP.has(k)) headers.append(k, l.slice(i + 1).trim());
		}
		const url = `https://${m[1]}${m[2] ?? "/"}`;
		const t = Date.now();
		const r = await fetch(url, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body, redirect: "manual" });
		log(`[gw] ${method} ${url.split("?")[0]!.slice(0, 160)} -> ${r.status} ${Date.now() - t}ms`);
		let head = `HTTP/1.1 ${r.status} ${r.statusText || "-"}\r\n`;
		for (const [k, v] of r.headers) {
			if (HOP.has(k) || k === "content-encoding") continue;
			let val = v;
			if (k === "location") { const u = /^https:\/\/([a-z0-9.-]+)(\/.*)?$/i.exec(v); if (u && gatewayAllows(u[1]!.toLowerCase(), policy)) val = `http://${GATEWAY}/https/${u[1]!.toLowerCase()}${u[2] ?? "/"}`; }
			head += `${k}: ${val}\r\n`;
		}
		// fetch() has already decoded the body, so its length is unknown: the body ends at the close.
		await send(enc.encode(head + "connection: close\r\n\r\n"));
		if (r.body && method !== "HEAD") {
			const rd = r.body.getReader();
			for (;;) {
				const { done: d, value } = await rd.read();
				if (d || closed()) break;
				await send(value);
			}
			if (closed()) void rd.cancel().catch(() => {});
		}
		finish(null);
}

/**
 * The LLM gateway (off unless LLM_GATEWAY=1 and the LLM_UPSTREAM, LLM_API_KEY secrets are set). The guest speaks plain
 * HTTP/1.1 to LLM_GATEWAY_ADDR:80; the Worker forwards an allowlisted request to the fixed upstream origin with the
 * real credential added, so the key never enters the guest: not its memory, disk, snapshots or traffic. Guest
 * credential headers are dropped, the upstream answer is streamed back with its headers filtered and every copy of
 * the key's bytes replaced (defence in depth: an upstream that echoes the request). Counters and a request budget
 * are per backend (one VM boot).
 */
export const LLM_GATEWAY_ADDR = "192.0.2.81";
const LLM_ROUTES: ReadonlyArray<readonly [method: "GET" | "POST", path: string]> = [["POST", "/v1/messages"], ["POST", "/v1/chat/completions"], ["GET", "/v1/models"]];
/** Binding mode speaks only OpenAI chat completions. */
const LLM_AI_ROUTES: ReadonlyArray<readonly [method: "GET" | "POST", path: string]> = [["POST", "/v1/chat/completions"], ["GET", "/v1/models"]];
const LLM_BUDGET_DEFAULT = 200;
/** Request headers from the guest that never go upstream: hop-by-hop, and anything that could carry a credential. */
const LLM_DROP = /^(host|connection|keep-alive|proxy-.*|transfer-encoding|content-length|te|trailer|upgrade|expect|authorization|cookie|.*api-key|.*token.*|.*auth.*|.*secret.*|x-forwarded-.*|forwarded|cf-.*)$/;
/** Upstream response headers the guest gets (everything else, set-cookie included, is dropped). */
const LLM_KEEP = /^(content-type|cache-control|retry-after|x-request-id|request-id|openai-processing-ms|x-ratelimit-.*|anthropic-ratelimit-.*)$/;

/** LLM_UPSTREAM=<origin>: forward with LLM_API_KEY added. */
export interface LlmFetchConfig { kind: "fetch"; upstream: string; key: string; header: string; scheme: string; budget: number }
/** LLM_UPSTREAM=binding: the Workers AI binding, one model (llm-ai.ts). */
export type LlmGatewayConfig = LlmFetchConfig | AiModeConfig;
export interface LlmGatewayStats { requests: number; refused: number; bytesUp: number; bytesDown: number; upstreamMs: number; inputTokens: number; outputTokens: number }

export interface LlmGatewayEnv {
	LLM_GATEWAY?: string; LLM_UPSTREAM?: string; LLM_API_KEY?: string; LLM_AUTH_HEADER?: string; LLM_BUDGET?: string;
	LLM_TOKEN_BUDGET?: string; LLM_MAX_TOKENS?: string; LLM_REASONING_MAX?: string;
	/** The Workers AI binding; only read when LLM_UPSTREAM=binding. */
	AI?: AiBinding;
}
const LLM_TOKEN_BUDGET_DEFAULT = 2_000_000, LLM_MAX_TOKENS_DEFAULT = 1024;
const nonNegInt = (x: string | undefined, d: number) => { const n = Number(x ?? d); return Number.isInteger(n) && n >= 0 ? n : d; };

/**
 * From the Worker env; null (gateway off) unless LLM_GATEWAY is "1" and either LLM_UPSTREAM is "binding" with an AI
 * binding (`ai` overrides it: the E2E fake) and a ledger, or LLM_UPSTREAM is an origin and LLM_API_KEY is set.
 */
export function llmGatewayConfig(env: LlmGatewayEnv, ledger: LlmLedger | null = null, ai: AiBinding | null = null): LlmGatewayConfig | null {
	if (env.LLM_GATEWAY !== "1") return null;
	const budget = nonNegInt(env.LLM_BUDGET, LLM_BUDGET_DEFAULT);
	if (env.LLM_UPSTREAM === "binding") {
		const binding = ai ?? env.AI ?? null;
		if (!binding || !ledger) return null;
		return {
			kind: "binding", ai: binding, budget, ledger,
			tokenBudget: nonNegInt(env.LLM_TOKEN_BUDGET, LLM_TOKEN_BUDGET_DEFAULT),
			maxTokens: Math.max(1, nonNegInt(env.LLM_MAX_TOKENS, LLM_MAX_TOKENS_DEFAULT)),
			effortMax: isEffort(env.LLM_REASONING_MAX) ? env.LLM_REASONING_MAX : "low",
		};
	}
	if (!env.LLM_API_KEY || !env.LLM_UPSTREAM) return null;
	let origin: string;
	try { origin = new URL(env.LLM_UPSTREAM).origin; } catch { return null; }
	if (!/^https?:\/\//.test(origin)) return null;
	// "authorization: Bearer" (the default), or a bare header name such as "x-api-key" (the key as the value).
	const [h = "authorization", sc] = (env.LLM_AUTH_HEADER ?? "authorization: Bearer").split(":").map((x) => x.trim());
	return { kind: "fetch", upstream: origin, key: env.LLM_API_KEY, header: h.toLowerCase(), scheme: sc ? `${sc} ` : "", budget };
}

/** Replaces every occurrence of `secret` in a byte stream, holding back only a tail that could start one. */
export function scrubber(secret: Uint8Array): { push(b: Uint8Array): Uint8Array; flush(): Uint8Array } {
	const mask = new Uint8Array(secret.length).fill(0x2a); // '*'
	let carry = new Uint8Array(0);
	const startsAt = (d: Uint8Array, i: number) => { for (let j = 0; j < secret.length && i + j < d.length; j++) if (d[i + j] !== secret[j]) return false; return true; };
	return {
		push(b) {
			const d = new Uint8Array(carry.length + b.length);
			d.set(carry); d.set(b, carry.length);
			let hold = d.length;
			for (let i = 0; i < d.length; i++) {
				if (!startsAt(d, i)) continue;
				if (i + secret.length <= d.length) { d.set(mask, i); i += secret.length - 1; } else { hold = i; break; }
			}
			carry = d.slice(hold);
			return d.subarray(0, hold);
		},
		flush() { const c = carry; carry = new Uint8Array(0); return c; },
	};
}

/** The request's trace, while one is open on this VM (trace.ts); null: not traced (the default). */
export type TraceRef = () => { t: Trace; parent: string } | null;
const noTrace: TraceRef = () => null;

/** Wrap a gateway io so each chunk written back to the guest is a trace point (kind, bytes). */
function tracedIo(io: GatewayIo, tr: { t: Trace; parent: string } | null): GatewayIo {
	if (!tr) return io;
	const dec = new TextDecoder();
	let n = 0;
	const t0 = Date.now(), firsts = new Set<string>();
	return { ...io, send: async (b) => {
		n++;
		const kind = chunkKind(dec.decode(b));
		tr.t.point("gw.chunk", tr.parent, { n, bytes: b.length, kind }, "worker-io");
		// The first chunk of each kind (reasoning, text, tool call), ms since the gateway request began (Worker I/O clock).
		if (!firsts.has(kind)) { firsts.add(kind); tr.t.point(`gw.first.${kind}`, tr.parent, { ms: Date.now() - t0, n }, "worker-io"); }
		await io.send(b);
	} };
}

async function handleLlm(lines: string[], body: Uint8Array, io0: GatewayIo, log: (m: string) => void, cfg: LlmGatewayConfig, st: LlmGatewayStats, traceRef: TraceRef = noTrace): Promise<void> {
	const tr0 = traceRef();
	const tr = tr0 ? { t: tr0.t, parent: tr0.t.begin("gateway.request", tr0.parent, { bytes: body.length, target: (lines[0] ?? "").split(" ")[1]?.slice(0, 40) ?? "" }) } : null;
	const io = tracedIo(io0, tr);
	try { await handleLlmTraced(lines, body, io, log, cfg, st, tr); } finally { if (tr) tr.t.end(tr.parent, { requests: st.requests, inTokens: st.inputTokens, outTokens: st.outputTokens, bytesDown: st.bytesDown }); }
}

async function handleLlmTraced(lines: string[], body: Uint8Array, io: GatewayIo, log: (m: string) => void, cfg: LlmGatewayConfig, st: LlmGatewayStats, tr: { t: Trace; parent: string } | null): Promise<void> {
	const { send, reply, finish, closed } = io;
	const [method = "", target = "", version = "", ...rest] = lines[0]!.split(" ");
	// Origin-form targets that match a route exactly: no absolute URIs, CONNECT, queries, encodings or dot segments.
	const routes = cfg.kind === "binding" ? LLM_AI_ROUTES : LLM_ROUTES;
	const route = rest.length === 0 && version.startsWith("HTTP/1.") && routes.some(([m, p]) => m === method && p === target);
	if (!route) { st.refused++; log(`[llm] refused ${method.slice(0, 10)} ${target.slice(0, 80).split("?")[0]}`); return reply(method === "CONNECT" ? 405 : 403, "llm gateway: route not allowed"); }
	if (st.requests >= cfg.budget) { st.refused++; log(`[llm] budget ${cfg.budget} spent`); return reply(429, "llm gateway: request budget spent"); }
	if (cfg.kind === "binding") return handleLlmAi(method, body, io, log, cfg, st, tr);
	st.requests++;
	const headers = new Headers();
	for (const l of lines.slice(1)) {
		const i = l.indexOf(":");
		const k = l.slice(0, i).trim().toLowerCase();
		if (i > 0 && !LLM_DROP.test(k) && k !== cfg.header) headers.append(k, l.slice(i + 1).trim());
	}
	headers.set(cfg.header, cfg.scheme + cfg.key);
	const t = Date.now();
	tr?.t.point("gw.upstream.start", tr.parent, { mode: "fetch" });
	const r = await fetch(cfg.upstream + target, { method, headers, body: method === "POST" ? body : undefined, redirect: "manual" });
	st.bytesUp += body.length;
	if (r.status >= 300 && r.status < 400) { void r.body?.cancel(); log(`[llm] ${method} ${target} -> ${r.status} refused (redirect)`); return reply(502, "llm gateway: upstream redirect refused"); }
	const enc = new TextEncoder(), sc = scrubber(enc.encode(cfg.key));
	let head = `HTTP/1.1 ${r.status} ${(r.statusText || "-").replace(/[^\x20-\x7e]/g, "")}\r\n`;
	for (const [k, v] of r.headers) if (LLM_KEEP.test(k) && !v.includes(cfg.key)) head += `${k}: ${v.replace(/[\r\n]/g, "")}\r\n`;
	await send(enc.encode(head + "connection: close\r\n\r\n"));
	let first = 0;
	if (r.body) {
		const rd = r.body.getReader();
		for (;;) {
			const { done: d, value } = await rd.read();
			if (d || closed()) break;
			if (!first) { first = Date.now() - t; tr?.t.point("gw.upstream.firstByte", tr.parent, { ms: first }); }
			const out = sc.push(value);
			st.bytesDown += out.length;
			if (out.length) await send(out);
		}
		if (closed()) void rd.cancel().catch(() => {});
		else { const tail = sc.flush(); st.bytesDown += tail.length; if (tail.length) await send(tail); }
	}
	const ms = Date.now() - t;
	st.upstreamMs += ms;
	log(`[llm] ${method} ${target} -> ${r.status} first=${first}ms total=${ms}ms n=${st.requests}/${cfg.budget} up=${st.bytesUp}B down=${st.bytesDown}B`);
	finish(null);
}

/** Binding mode (llm-ai.ts): GET /v1/models, or one POST /v1/chat/completions as one env.AI.run(). */
async function handleLlmAi(method: string, body: Uint8Array, io: GatewayIo, log: (m: string) => void, cfg: AiModeConfig, st: LlmGatewayStats, tr: { t: Trace; parent: string } | null): Promise<void> {
	if (method === "GET") return jsonReply(io, aiModels());
	const { reply } = io;
	const req = aiRequest(body, cfg);
	if (req.kind === "refused") { st.refused++; log(`[llm] refused: ${req.why}`); return reply(req.status, `llm gateway: ${req.why}`); }
	// Admission counts what is spent plus the max output of every request in flight, so concurrent requests cannot all
	// pass at once; a request can still overshoot by its own input + max output (the binding reports usage at the end).
	const used = cfg.ledger.read(), reserve = req.maxTokens;
	if (used.input + used.output + cfg.ledger.inflight >= cfg.tokenBudget) { st.refused++; log(`[llm] token budget ${cfg.tokenBudget} spent (${used.input}+${used.output}, ${cfg.ledger.inflight} in flight)`); return reply(429, "llm gateway: token budget spent"); }
	tr?.t.point("gw.budget.ok", tr.parent, { used: used.input + used.output, reserve, effort: String(req.input.reasoning_effort) });
	cfg.ledger.inflight += reserve;
	try { await aiCall(req, io, log, cfg, st, tr); } finally { cfg.ledger.inflight -= reserve; }
}

async function jsonReply({ send, finish }: GatewayIo, o: unknown): Promise<void> {
	const enc = new TextEncoder(), b = enc.encode(JSON.stringify(o));
	await send(enc.encode(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${b.length}\r\nconnection: close\r\n\r\n`));
	await send(b);
	finish(null);
}

async function aiCall(req: Extract<AiRequest, { kind: "ok" }>, io: GatewayIo, log: (m: string) => void, cfg: AiModeConfig, st: LlmGatewayStats, tr: { t: Trace; parent: string } | null): Promise<void> {
	const { send, reply, finish, closed } = io, enc = new TextEncoder();
	st.requests++;
	st.bytesUp += req.bytes;
	const t = Date.now();
	let first = 0;
	const charge = (u: { input: number; output: number }) => { st.inputTokens += u.input; st.outputTokens += u.output; const tl = Date.now(); cfg.ledger.add({ requests: 1, ...u }); tr?.t.point("gw.ledger", tr.parent, { ms: Date.now() - tl, in: u.input, out: u.output }); };
	tr?.t.point("gw.upstream.start", tr.parent, { mode: "binding" });
	let r: unknown;
	// The binding's errors are fixed strings here: only the error's name goes to the log.
	try { r = await cfg.ai.run(LLM_AI_MODEL, req.input); } catch (e) { log(`[llm] AI.run failed: ${e instanceof Error ? e.name : "error"}`); cfg.ledger.add({ requests: 1, input: 0, output: 0 }); return reply(502, "llm gateway: model call failed"); }
	let u: { input: number; output: number };
	if (req.stream) {
		if (!(r instanceof ReadableStream)) { log("[llm] AI.run: no stream"); cfg.ledger.add({ requests: 1, input: 0, output: 0 }); return reply(502, "llm gateway: model call failed"); }
		await send(enc.encode("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nconnection: close\r\n\r\n"));
		tr?.t.point("gw.upstream.returned", tr.parent, { ms: Date.now() - t });
		u = await aiStream(r, async (l) => { if (!first) { first = Date.now() - t; tr?.t.point("gw.upstream.firstByte", tr.parent, { ms: first }); } const b = enc.encode(l); st.bytesDown += b.length; await send(b); }, closed);
		charge(u);
		finish(null);
	} else {
		const c = aiCompletion(r);
		u = c.usage;
		first = Date.now() - t;
		charge(u);
		await jsonReply(io, c.body);
	}
	const ms = Date.now() - t;
	st.upstreamMs += ms;
	const v = cfg.ledger.read();
	log(`[llm] ai ${req.stream ? "stream" : "json"} max=${String(req.input.max_completion_tokens)} effort=${String(req.input.reasoning_effort)} first=${first}ms total=${ms}ms in=${u.input} out=${u.output} n=${st.requests}/${cfg.budget} vm_tokens=${v.input + v.output}/${cfg.tokenBudget}`);
}

const refused = (ev: NetConnectionEvents, why: string): NetConnection => {
	queueMicrotask(() => ev.onClose(new Error(why)));
	return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
};

export function socketsBackend(log0: (m: string) => void = () => {}, policy: EgressPolicy = STRICT_EGRESS, llm: LlmGatewayConfig | null = null, traceRef: TraceRef = noTrace, deps: DepsFetcher | null = null): NetBackend & { llmStats: LlmGatewayStats } {
	const llmStats: LlmGatewayStats = { requests: 0, refused: 0, bytesUp: 0, bytesDown: 0, upstreamMs: 0, inputTokens: 0, outputTokens: 0 };
	// The guest decides how often these lines happen: at most LOG_MAX of them per VM (logs are an array or Workers Logs).
	let logged = 0;
	const log = (m: string) => { if (logged < LOG_MAX) log0(m.slice(0, 300)); else if (logged === LOG_MAX) log0("[net] further log lines dropped"); logged++; };
	const open = new Set<{ close(): Promise<void> }>();
	/** Addresses that lookups of allowed names returned (a strict policy connects only to these). */
	const resolved = new Set<string>();
	let conns = 0, lookups = 0;
	return {
		llmStats,
		connect({ host, port }, ev) {
			if (conns >= MAX_CONNS) { log(`[net] refused ${host}:${port}: ${MAX_CONNS} connections open`); return refused(ev, "too many connections"); }
			if (host === GATEWAY && port === 80) { conns++; let ended = false; return gateway(ev, log, policy, () => { if (!ended) { ended = true; conns--; } }, deps); }
			if (llm && host === LLM_GATEWAY_ADDR && port === 80) {
				conns++; let ended = false;
				return httpServer(ev, log, () => { if (!ended) { ended = true; conns--; } }, (lines, body, io) => handleLlm(lines, body, io, log, llm, llmStats, traceRef));
			}
			if (privateAddress(host) || (!policy.open && (!resolved.has(host) || !policy.ports.includes(port)))) {
				log(`[net] egress refused ${host}:${port}`);
				return refused(ev, "egress not allowed");
			}
			conns++;
			let closed = false, paused = false, buffered = 0;
			let wake: (() => void) | undefined;
			let s: ReturnType<typeof connect>;
			const fin = (err: Error | null) => {
				if (closed) return;
				closed = true;
				conns--;
				open.delete(s);
				wake?.();
				try { void s.close().catch(() => {}); } catch { /* never opened */ }
				ev.onClose(err);
			};
			try {
				s = connect({ hostname: host, port }, { allowHalfOpen: true });
			} catch (e) {
				queueMicrotask(() => { if (!closed) { closed = true; conns--; ev.onClose(e as Error); } });
				return { write() {}, end() {}, destroy() { closed = true; }, pause() {}, resume() {}, buffered: 0 };
			}
			open.add(s);
			const w = s.writable.getWriter();
			const r = s.readable.getReader();
			const pump = async () => {
				try {
					for (;;) {
						if (paused) await new Promise<void>((res) => { wake = res; });
						if (closed) return;
						const { done, value } = await r.read();
						if (closed) return;
						if (done) { ev.onEnd(); return; }
						ev.onData(value as Uint8Array);
					}
				} catch (e) { fin(e as Error); }
			};
			s.opened.then(() => { if (!closed) { ev.onConnect(); void pump(); } }, (e) => { log(`[net] ${host}:${port}: ${e}`); fin(e as Error); });
			s.closed.then(() => fin(null), (e) => fin(e as Error));
			return {
				write(data) {
					if (closed) return;
					const n = data.length;
					buffered += n;
					w.write(data.slice()).then(() => { buffered -= n; if (!closed) ev.onDrain(); }, (e) => fin(e as Error));
				},
				end() { if (!closed) void w.close().catch(() => {}); },
				destroy() { if (!closed) conns--; closed = true; open.delete(s); wake?.(); void s.close().catch(() => {}); },
				pause() { paused = true; },
				resume() { paused = false; const f = wake; wake = undefined; f?.(); },
				get buffered() { return buffered; },
			};
		},
		async lookup(name) {
			// A strict policy answers only allowed names: any other lookup went to the public DNS
			// (a way out for data, as <data>.attacker.example, even with TCP closed).
			if (!policy.open && !hostAllowed(name, policy)) throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: "ENOTFOUND" });
			if (lookups >= MAX_LOOKUPS) throw new Error("too many lookups in flight");
			lookups++;
			try {
				const r = await fetch(`${DOH}?name=${encodeURIComponent(name)}&type=A`, { headers: { accept: "application/dns-json" } });
				const j = await r.json() as { Status: number; Answer?: Array<{ type: number; data: string }> };
				const addrs = (j.Answer ?? []).filter((a) => a.type === 1).map((a) => a.data).filter((a) => !privateAddress(a));
				if (j.Status === 3 || !addrs.length) throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: "ENOTFOUND" });
				for (const a of addrs) resolved.add(a);
				return addrs;
			} finally { lookups--; }
		},
		close() {
			for (const s of open) void s.close().catch(() => {});
			open.clear();
		},
	};
}
