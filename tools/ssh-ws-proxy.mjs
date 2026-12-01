#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// ssh ProxyCommand over a WebSocket: stdin -> binary frames, binary frames -> stdout. No dependencies (Node >= 22).
//   ssh -o ProxyCommand="node tools/ssh-ws-proxy.mjs wss://<host>/vm/<vm>/tcp/22" user@vm-<vm>
// Env: SSH_WS_TOKEN or SSH_WS_TOKEN_FILE (sent as "authorization: Bearer <token>"); SSH_WS_HEADERS_FILE: extra
// request headers, one "name: value" per line (e.g. for an access proxy in front of the Worker). Nothing is printed
// to stdout except the tunnel bytes; errors go to stderr.
import fs from "node:fs";
const url = process.argv[2];
if (!url || !/^wss?:\/\//.test(url)) { process.stderr.write("usage: ssh-ws-proxy.mjs wss://host/vm/<vm>/tcp/22\n"); process.exit(2); }
const read = (f) => fs.readFileSync(f, "utf8").trim();
const headers = {};
const token = process.env.SSH_WS_TOKEN || (process.env.SSH_WS_TOKEN_FILE ? read(process.env.SSH_WS_TOKEN_FILE) : "");
if (token) headers.authorization = `Bearer ${token}`;
if (process.env.SSH_WS_HEADERS_FILE) {
	for (const l of read(process.env.SSH_WS_HEADERS_FILE).split("\n")) {
		const i = l.indexOf(":");
		if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
	}
}
// Node's WebSocket (undici) takes request headers as a non-standard init option.
const ws = new WebSocket(url, { headers });
ws.binaryType = "arraybuffer";
const pending = [];
let open = false;
process.stdin.on("data", (b) => { if (open) ws.send(b); else pending.push(b); });
process.stdin.on("end", () => { try { ws.close(1000); } catch { /* closed */ } });
ws.addEventListener("open", () => { open = true; for (const b of pending.splice(0)) ws.send(b); });
ws.addEventListener("message", (e) => { if (typeof e.data !== "string") process.stdout.write(new Uint8Array(e.data)); });
ws.addEventListener("close", (e) => { if (e.code !== 1000 && e.code !== 1005) process.stderr.write(`ssh-ws-proxy: closed ${e.code} ${e.reason}\n`); process.exit(e.code === 1000 || e.code === 1005 ? 0 : 1); });
ws.addEventListener("error", (e) => { process.stderr.write(`ssh-ws-proxy: ${e.message ?? "websocket error"}\n`); process.exit(1); });
