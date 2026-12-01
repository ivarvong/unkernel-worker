// SPDX-License-Identifier: MIT
// The guest's network on Workers: TCP through cloudflare:sockets connect(),
// DNS over HTTPS. No UDP (the SDK answers DHCP and DNS itself).
import { connect } from "cloudflare:sockets";
import { MIRROR_SINK_ADDR, mirrorSinkConn, type MirrorSink } from "./mirror.ts";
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

function gateway(ev: NetConnectionEvents, log: (m: string) => void, policy: EgressPolicy, onEnd: () => void): NetConnection {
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
	const handle = async (lines: string[], body: Uint8Array) => {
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
				if (d || closed) break;
				await send(value);
			}
			if (closed) void rd.cancel().catch(() => {});
		}
		finish(null);
	};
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

const refused = (ev: NetConnectionEvents, why: string): NetConnection => {
	queueMicrotask(() => ev.onClose(new Error(why)));
	return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
};

/** `sink`: the mirror upload sink (mirror.ts), reachable at MIRROR_SINK_ADDR:80 only when given. */
export function socketsBackend(log0: (m: string) => void = () => {}, policy: EgressPolicy = STRICT_EGRESS, sink: MirrorSink | null = null): NetBackend {
	// The guest decides how often these lines happen: at most LOG_MAX of them per VM (logs are an array or Workers Logs).
	let logged = 0;
	const log = (m: string) => { if (logged < LOG_MAX) log0(m.slice(0, 300)); else if (logged === LOG_MAX) log0("[net] further log lines dropped"); logged++; };
	const open = new Set<{ close(): Promise<void> }>();
	/** Addresses that lookups of allowed names returned (a strict policy connects only to these). */
	const resolved = new Set<string>();
	let conns = 0, lookups = 0;
	return {
		connect({ host, port }, ev) {
			if (conns >= MAX_CONNS) { log(`[net] refused ${host}:${port}: ${MAX_CONNS} connections open`); return refused(ev, "too many connections"); }
			if (host === GATEWAY && port === 80) { conns++; let ended = false; return gateway(ev, log, policy, () => { if (!ended) { ended = true; conns--; } }); }
			if (sink && host === MIRROR_SINK_ADDR && port === 80) { conns++; let ended = false; return mirrorSinkConn(ev, log, sink, () => { if (!ended) { ended = true; conns--; } }); }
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
