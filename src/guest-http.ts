// SPDX-License-Identifier: MIT
// HTTP/1.1 keep-alive to a server in the guest (docs/fastapi/README.md "One request, hop by hop"). vm.fetch()
// (fetchOver) opens a kwtty CONNECT session and a guest TCP connection per request and closes both after it
// (Connection: close): per request the guest runs kwtty's session setup and teardown and the server's accept and
// close. This keeps idle connections per web kernel and sends the next request on one, as a reverse proxy does.
// Only for request bodies of known length; a response is streamed, and its connection goes back to the pool once
// its body is read to the end (Content-Length or chunked), unless the server said Connection: close.
import { Input, readHead, latin1Bytes } from "../unkernel/js/core/http.ts";

export interface Duplex { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }
interface Conn { w: WritableStreamDefaultWriter<Uint8Array>; r: ReadableStreamDefaultReader<Uint8Array>; inp: Input; used: number; at: number }

/**
 * An idle connection older than this is closed, not reused. Must stay under the guest server's own keep-alive timeout
 * (guest/fastapi/start.sh: uvicorn --timeout-keep-alive 600) so the server never closes a connection we are about to
 * reuse; it is also above the web kernel's idle stop (5 min), so within one VM lifetime a connection is not reopened.
 */
export const POOL_IDLE_MS = 330_000;
const MAX_IDLE = 16;
const NO_BODY = new Set([204, 205, 304]);

export class GuestHttpPool {
	#idle: Conn[] = [];
	stats = { opened: 0, reused: 0, retried: 0, closedIdle: 0, notReused: 0, prewarmFailed: 0 };
	constructor(private readonly connect: (port: number) => Promise<Duplex>, private readonly port = 80) {}

	#drop(c: Conn): void {
		c.w.abort().catch(() => {});
		c.r.cancel().catch(() => {});
	}

	async #open(): Promise<Conn> {
		const d = await this.connect(this.port);
		this.stats.opened++;
		const r = d.readable.getReader();
		return { w: d.writable.getWriter(), r, inp: new Input(r), used: 0, at: 0 };
	}

	#take(): Conn | undefined {
		const now = Date.now();
		for (let c = this.#idle.pop(); c; c = this.#idle.pop()) {
			if (now - c.at < POOL_IDLE_MS && !c.inp.eof) return c;
			this.stats.closedIdle++;
			this.#drop(c);
		}
		return undefined;
	}

	#give(c: Conn): void {
		c.at = Date.now();
		if (this.#idle.length >= MAX_IDLE) { this.#drop(c); return; }
		this.#idle.push(c);
	}

	/** Open one connection and park it idle (no request): the next request reuses it instead of paying the CONNECT. */
	async prewarm(): Promise<void> {
		try { this.#give(await this.#open()); } catch { this.stats.prewarmFailed++; }
	}

	close(): void {
		for (const c of this.#idle.splice(0)) this.#drop(c);
	}

	/**
	 * One request. `head` is the request line and headers without Connection/Content-Length (added here). A request
	 * that found its reused connection closed before any response byte is sent again once on a new connection (the
	 * server closed the idle connection before it read the request). `mark` names the steps (src/otel.ts).
	 */
	async request(method: string, target: string, headers: [string, string][], body: Uint8Array | null, mark: (name: string, attrs?: Record<string, string | number>) => void = () => {}): Promise<Response> {
		let head = `${method} ${target} HTTP/1.1\r\n`;
		for (const [k, v] of headers) head += `${k}: ${v}\r\n`;
		if (body) head += `Content-Length: ${body.length}\r\n`;
		else if (method === "POST" || method === "PUT" || method === "PATCH") head += "Content-Length: 0\r\n";
		head += "\r\n";
		const hb = latin1Bytes(head);
		const bytes = body?.length ? concat(hb, body) : hb;
		for (let attempt = 0; ; attempt++) {
			let c = attempt ? undefined : this.#take();
			const reused = !!c;
			if (c) { this.stats.reused++; mark("reuse", { uses: c.used }); }
			else { mark("connect"); c = await this.#open(); mark("connected"); }
			c.used++;
			let got = false;
			try {
				mark("write", { bytes: bytes.length });
				await c.w.write(bytes);
				mark("written");
				c.inp.lineBytes = 0;
				if (!c.inp.buffered && !(await c.inp.more())) throw new StaleConn();
				got = true;
				mark("read0", { bytes: c.inp.buffered });
				const res = await readHead(c.inp);
				mark("head", { status: res.status });
				return this.#response(c, method, res.status, res.statusText, res.headers, mark);
			} catch (e) {
				this.#drop(c);
				if (reused && !got && attempt === 0) { this.stats.retried++; mark("retry"); continue; }
				throw e;
			}
		}
	}

	#response(c: Conn, method: string, status: number, statusText: string, raw: [string, string][], mark: (n: string, a?: Record<string, string | number>) => void): Response {
		const headers = new Headers();
		let te = "", cl: number | null = null, close = false;
		for (const [k, v] of raw) {
			if (k === "transfer-encoding") te = v.toLowerCase();
			else if (k === "content-length") cl = Number(v);
			else if (k === "connection") close = v.toLowerCase().split(",").some((t) => t.trim() === "close");
			if (k === "connection" || k === "keep-alive" || k === "transfer-encoding" || k === "content-length" || k === "trailer" || k === "upgrade") continue;
			headers.append(k, v);
		}
		const chunked = te.split(",").map((x) => x.trim()).at(-1) === "chunked";
		const done = () => { mark("body"); if (close) { this.stats.notReused++; this.#drop(c); } else this.#give(c); };
		if (method === "HEAD" || NO_BODY.has(status) || (!chunked && cl === 0)) { done(); return new Response(null, { status, statusText, headers }); }
		if (!chunked && cl === null) {
			// Delimited by EOF: stream to the end, never reused.
			this.stats.notReused++;
			const inp = c.inp;
			return new Response(new ReadableStream<Uint8Array>({
				pull: async (ctl) => { if (!inp.buffered && !(await inp.more())) { mark("body"); ctl.close(); return; } ctl.enqueue(inp.take(Infinity)); },
				cancel: () => this.#drop(c),
			}, { highWaterMark: 0 }), { status, statusText, headers });
		}
		const inp = c.inp;
		let left = chunked ? 0 : cl!, state: "size" | "data" | "crlf" | "trailers" = "size";
		const truncated = () => new TypeError("guest http: the connection closed before the end of the response body");
		return new Response(new ReadableStream<Uint8Array>({
			pull: async (ctl) => {
				try {
					for (;;) {
						if (!chunked) {
							if (!left) { done(); ctl.close(); return; }
							if (!inp.buffered && !(await inp.more())) throw truncated();
							const p = inp.take(left);
							left -= p.length;
							ctl.enqueue(p);
							if (!left) { done(); ctl.close(); }
							return;
						}
						if (state === "size") {
							const line = await inp.readLine(4096);
							if (line === null) throw truncated();
							const m = /^([0-9a-fA-F]{1,13})[\t ]*(?:;.*)?$/.exec(line);
							if (!m) throw new TypeError("guest http: malformed chunk size");
							left = parseInt(m[1]!, 16);
							state = left ? "data" : "trailers";
							continue;
						}
						if (state === "data") {
							if (!inp.buffered && !(await inp.more())) throw truncated();
							const p = inp.take(left);
							left -= p.length;
							if (!left) state = "crlf";
							ctl.enqueue(p);
							return;
						}
						const line = await inp.readLine(state === "crlf" ? 2 : 65536);
						if (state === "crlf") { if (line !== "") throw truncated(); state = "size"; continue; }
						if (line === null || line === "") { done(); ctl.close(); return; }
					}
				} catch (e) {
					this.#drop(c);
					ctl.error(e);
				}
			},
			cancel: () => this.#drop(c),
		}, { highWaterMark: 0 }), { status, statusText, headers });
	}
}

class StaleConn extends Error { constructor() { super("guest http: the connection closed before a response"); } }

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const o = new Uint8Array(a.length + b.length);
	o.set(a);
	o.set(b, a.length);
	return o;
}
