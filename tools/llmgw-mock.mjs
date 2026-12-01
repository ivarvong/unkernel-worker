// SPDX-License-Identifier: MIT
// Mock OpenAI chat-completions upstream for the LLM gateway (src/net.ts handleLlm): e2e.sh --llmgw. Local only.
// Env: DEV_VARS (the dev server .dev.vars; the expected key is its LLM_API_KEY), MOCK_LOG (JSONL of every request: headers + body).
// 401 unless authorization == "Bearer <canary>". Streams 20 tokens over ~2 s. Triggers in the last user message:
//   "run ls"        -> one tool call bash {"command":"ls /"}, then a text reply after the tool result
//   "ECHO_HEADERS"  -> 400 whose body (and an x-request-id header) echo the request headers (credential included)
//   "SLOW"          -> the text reply 30 times over (~60 s)
//   "REDIRECT"      -> 302 to the mock's own /elsewhere
//   "FIRSTDELAY=<ms>" -> wait <ms> before the first chunk
import http from "node:http";
import fs from "node:fs";
const canary = /^LLM_API_KEY=(.*)$/m.exec(fs.readFileSync(process.env.DEV_VARS, "utf8"))[1].trim();
const LOG = process.env.MOCK_LOG;
const PORT = Number(process.env.MOCK_PORT || 8896);
const TOKENS = "Hello there from the mock model , streaming one token at a time to prove SSE flows through the gateway .".split(" ");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "cmpl-mock", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock-1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const text = (m) => typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c.text ?? "").join("") : "";

http.createServer(async (req, res) => {
	const parts = [];
	for await (const c of req) parts.push(c);
	const raw = Buffer.concat(parts);
	let body = null;
	try { body = raw.length ? JSON.parse(raw.toString("utf8")) : null; } catch { body = { unparsed: raw.length }; }
	const auth = req.headers["authorization"] ?? "";
	const ok = auth === `Bearer ${canary}`;
	fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), method: req.method, url: req.url, headers: req.headers, ok, bodyBytes: raw.length, body }) + "\n");
	if (!ok) { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "bad credential (mock)" } })); }
	if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json", "set-cookie": "s=1" }); return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] })); }
	if (!(req.method === "POST" && req.url === "/v1/chat/completions")) { res.writeHead(404); return res.end("mock: no route\n"); }
	const msgs = body?.messages ?? [];
	const lastUser = [...msgs].reverse().find((m) => m.role === "user");
	const u = text(lastUser);
	if (u.includes("ECHO_HEADERS")) {
		res.writeHead(400, { "content-type": "application/json", "x-request-id": `echo ${auth}`, "set-cookie": `k=${auth}` });
		return res.end(JSON.stringify({ error: { message: "echo", headers: req.headers } }));
	}
	if (u.includes("REDIRECT")) { res.writeHead(302, { location: `http://127.0.0.1:${PORT}/elsewhere` }); return res.end(); }
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "set-cookie": "session=mock" });
	const sawTool = msgs.some((m) => m.role === "tool");
	// "FIRSTDELAY=<ms>" in the last user message: wait that long before the first chunk (trace e2e: injected model latency).
	const fd = /FIRSTDELAY=(\d{1,5})/.exec(u);
	if (fd) await sleep(Number(fd[1]));
	res.write(chunk({ role: "assistant", content: "" }));
	if (u.includes("run ls") && !sawTool) {
		await sleep(100);
		res.write(chunk({ tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: "bash", arguments: "" } }] }));
		for (const a of ['{"comm', 'and":"ls', ' /"}']) { await sleep(100); res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: a } }] })); }
		res.write(chunk({}, "tool_calls"));
	} else {
		const toks = sawTool ? ["Tool", " said:", " " + text(msgs.filter((m) => m.role === "tool").at(-1)).replace(/\s+/g, " ").slice(0, 60)] : Array.from({ length: u.includes("SLOW") ? 30 : 1 }, () => TOKENS).flat().map((t, i) => (i ? " " : "") + t);
		for (const t of toks) { await sleep(100); res.write(chunk({ content: t })); }
		res.write(chunk({}, "stop"));
	}
	res.write(`data: ${JSON.stringify({ id: "cmpl-mock", object: "chat.completion.chunk", created: 0, model: "mock-1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } })}\n\n`);
	res.end("data: [DONE]\n\n");
}).listen(PORT, "127.0.0.1", () => console.log(`mock on 127.0.0.1:${PORT}`));
