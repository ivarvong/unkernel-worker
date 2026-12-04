// SPDX-License-Identifier: MIT
// The LLM gateway's Workers AI mode (LLM_UPSTREAM=binding): the guest's OpenAI chat-completions request becomes one
// env.AI.run() of the one allowlisted model, and the answer goes back as OpenAI chat-completions (SSE chunks or one
// JSON object). There is no key anywhere: the binding is the credential, and it never leaves the Worker. The guest
// picks only from a small whitelist of request fields; the Worker caps the output tokens and the reasoning effort,
// and charges the usage the binding reports to a per-VM token ledger (the VM Durable Object's storage).
//
// What the binding returns for @cf/thinkingmachines/inkling-2-small (recorded 2026-12-01; recorded replies in
// llm-fake.ts): with stream: true, a ReadableStream of SSE `data:` lines that are already OpenAI
// chat.completion.chunk objects, plus extras: a per-chunk *incremental* `usage` (with `neurons`), a random `p`
// padding field, reasoning in both `reasoning` and `reasoning_content`, a trailing chunk with `choices: []`, then
// `{"response":"","usage":{totals}}` and `data: [DONE]`. Without stream, one chat.completion object.

/** The binding's surface this file uses (workers-types `Ai` has it; tests pass a fake). */
export interface AiBinding { run(model: string, inputs: Record<string, unknown>): Promise<unknown> }
export interface LlmUsage { requests: number; input: number; output: number }
/** Per-VM token accounting that survives reboots (the VM Durable Object's SQLite). */
export interface LlmLedger {
	read(): LlmUsage;
	add(u: LlmUsage): void;
	/** Output tokens reserved by requests in flight (in memory: one Durable Object serves every boot of the VM). */
	inflight: number;
}

export const LLM_AI_MODEL = "@cf/thinkingmachines/inkling-2-small";
/** USD per token, from the model page (2026-12-01): $0.30 per M input, $1.00 per M output. */
const PRICE_IN = 0.30 / 1e6, PRICE_OUT = 1.00 / 1e6;
export const llmCostUsd = (u: { input: number; output: number }): number => +(u.input * PRICE_IN + u.output * PRICE_OUT).toFixed(6);

const EFFORTS = ["none", "minimal", "low", "medium", "high", "max"] as const;
export type Effort = typeof EFFORTS[number];
export const isEffort = (x: unknown): x is Effort => EFFORTS.some((e) => e === x);

export interface AiModeConfig {
	kind: "binding";
	ai: AiBinding;
	/** Requests per kernel boot (the gateway's existing cap). */
	budget: number;
	/** Input + output tokens per VM, all boots together (the ledger). */
	tokenBudget: number;
	/** The most output tokens one request may ask for; also the default. */
	maxTokens: number;
	/** The highest reasoning effort a request may ask for; also the default. */
	effortMax: Effort;
	ledger: LlmLedger;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | null => (typeof x === "object" && x !== null && !Array.isArray(x) ? Object.fromEntries(Object.entries(x)) : null);
const str = (x: unknown): string | null => (typeof x === "string" ? x : null);
const int = (x: unknown): number | null => (typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : null);

export type AiRequest =
	| { kind: "ok"; stream: boolean; input: Json; maxTokens: number; bytes: number }
	| { kind: "refused"; status: 400 | 403; why: string };

/**
 * The guest's chat-completions body -> env.AI.run inputs. Only these fields pass: messages, tools, tool_choice,
 * parallel_tool_calls, stream, temperature, top_p, stop, seed, max_(completion_)tokens (capped), reasoning_effort
 * (capped). Everything else (model options, metadata, store, web search, response_format...) is dropped.
 */
export function aiRequest(body: Uint8Array, cfg: Pick<AiModeConfig, "maxTokens" | "effortMax">): AiRequest {
	let parsed: unknown;
	try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch { return { kind: "refused", status: 400, why: "body is not JSON" }; }
	const req = obj(parsed);
	if (!req) return { kind: "refused", status: 400, why: "body is not an object" };
	if (req.model !== LLM_AI_MODEL) return { kind: "refused", status: 403, why: "model not allowed" };
	if (!Array.isArray(req.messages) || req.messages.length === 0) return { kind: "refused", status: 400, why: "messages missing" };
	const stream = req.stream === true;
	const asked = int(req.max_completion_tokens) ?? int(req.max_tokens) ?? cfg.maxTokens;
	const effort = isEffort(req.reasoning_effort) && EFFORTS.indexOf(req.reasoning_effort) < EFFORTS.indexOf(cfg.effortMax) ? req.reasoning_effort : cfg.effortMax;
	const maxTokens = Math.min(Math.max(asked, 1), cfg.maxTokens);
	const input: Json = { messages: req.messages, stream, max_completion_tokens: maxTokens, reasoning_effort: effort };
	for (const k of ["tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "seed"] as const) if (req[k] !== undefined && req[k] !== null) input[k] = req[k];
	if (stream) input.stream_options = { include_usage: true };
	return { kind: "ok", stream, input, maxTokens, bytes: body.length };
}

const usageOf = (u: unknown): { input: number; output: number } => {
	const o = obj(u);
	return { input: int(o?.prompt_tokens) ?? 0, output: int(o?.completion_tokens) ?? 0 };
};
const openAiUsage = (u: { input: number; output: number }) => ({ prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output });

function toolCalls(x: unknown): Json[] | null {
	if (!Array.isArray(x)) return null;
	return x.flatMap((t): Json[] => {
		const o = obj(t), f = obj(o?.function);
		if (!o) return [];
		const fn: Json = {};
		if (str(f?.name) !== null) fn.name = f?.name;
		if (str(f?.arguments) !== null) fn.arguments = f?.arguments;
		const out: Json = { index: int(o.index) ?? 0, function: fn };
		if (str(o.id) !== null) out.id = o.id;
		if (o.type === "function") out.type = "function";
		return [out];
	});
}

/** One assistant delta or message: role, content, reasoning_content (the first of reasoning_content/reasoning), tool_calls. */
function message(x: unknown): Json {
	const d = obj(x), out: Json = {};
	if (!d) return out;
	if (str(d.role) !== null) out.role = d.role;
	if (str(d.content) !== null) out.content = d.content;
	const r = str(d.reasoning_content) ?? str(d.reasoning);
	if (r !== null) out.reasoning_content = r;
	const tc = toolCalls(d.tool_calls);
	if (tc && tc.length) out.tool_calls = tc;
	return out;
}

const FINISH = ["stop", "length", "tool_calls", "content_filter", "function_call"] as const;
const finish = (x: unknown): typeof FINISH[number] | null => FINISH.find((f) => f === x) ?? null;

export type AiEvent =
	| { kind: "chunk"; chunk: Json }
	| { kind: "usage"; total: { input: number; output: number } }
	| { kind: "delta-usage"; add: { input: number; output: number } }
	| { kind: "skip" };

/** One binding SSE `data:` payload -> what the guest gets (an OpenAI chunk without the extras) and the usage it carries. */
export function aiEvent(data: string): AiEvent[] {
	let parsed: unknown;
	try { parsed = JSON.parse(data); } catch { return [{ kind: "skip" }]; }
	const c = obj(parsed);
	if (!c) return [{ kind: "skip" }];
	// The trailing {"response":"","usage":{totals}}: the binding's own sum for the request.
	if ("response" in c && !("choices" in c)) return [{ kind: "usage", total: usageOf(c.usage) }];
	const add = usageOf(c.usage);
	const out: AiEvent[] = add.input || add.output ? [{ kind: "delta-usage", add }] : [];
	const choices = Array.isArray(c.choices) ? c.choices : [];
	if (!choices.length) return out;
	const chunk = {
		id: str(c.id) ?? "chatcmpl-gw", object: "chat.completion.chunk", created: int(c.created) ?? 0, model: LLM_AI_MODEL,
		choices: choices.map((ch) => { const o = obj(ch); return { index: int(o?.index) ?? 0, delta: message(o?.delta), finish_reason: finish(o?.finish_reason) }; }),
	};
	return [...out, { kind: "chunk", chunk }];
}

/** The non-streaming result -> an OpenAI chat.completion (extras dropped) and its usage. */
export function aiCompletion(x: unknown): { body: Json; usage: { input: number; output: number } } {
	const c = obj(x), usage = usageOf(c?.usage);
	const choices = Array.isArray(c?.choices) ? c.choices : [];
	return {
		usage,
		body: {
			id: str(c?.id) ?? "chatcmpl-gw", object: "chat.completion", created: int(c?.created) ?? 0, model: LLM_AI_MODEL,
			choices: choices.map((ch) => { const o = obj(ch); return { index: int(o?.index) ?? 0, message: { role: "assistant", content: null, ...message(o?.message) }, finish_reason: finish(o?.finish_reason) }; }),
			usage: openAiUsage(usage),
		},
	};
}

/**
 * Streams a binding SSE body to `emit` as guest SSE lines; returns the request's usage (the binding's total, else the sum
 * of its deltas). It reads to the end even after the guest hangs up, so an early close cannot dodge the ledger.
 */
export async function aiStream(body: ReadableStream<Uint8Array>, emit: (line: string) => Promise<void>, closed: () => boolean): Promise<{ input: number; output: number }> {
	const dec = new TextDecoder(), rd = body.getReader();
	let buf = "";
	const acc: { total: { input: number; output: number } | null } = { total: null };
	const sum = { input: 0, output: 0 };
	const line = async (l: string) => {
		if (!l.startsWith("data:")) return;
		const data = l.slice(5).trim();
		if (data === "[DONE]" || !data) return;
		for (const e of aiEvent(data)) {
			if (e.kind === "chunk") { if (!closed()) await emit(`data: ${JSON.stringify(e.chunk)}\n\n`); }
			else if (e.kind === "usage") acc.total = e.total;
			else if (e.kind === "delta-usage") { sum.input += e.add.input; sum.output += e.add.output; }
		}
	};
	for (;;) {
		const { done, value } = await rd.read();
		// A guest that hangs up does not stop the read: the request is charged the usage the binding reports at the end.
		if (done) break;
		buf += dec.decode(value, { stream: true });
		let i: number;
		while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1); await line(l); }
	}
	await line(buf);
	const u = acc.total ?? sum;
	if (!closed()) await emit(`data: ${JSON.stringify({ id: "chatcmpl-gw-usage", object: "chat.completion.chunk", created: 0, model: LLM_AI_MODEL, choices: [], usage: openAiUsage(u) })}\n\ndata: [DONE]\n\n`);
	return u;
}

export const aiModels = (): Json => ({ object: "list", data: [{ id: LLM_AI_MODEL, object: "model", created: 0, owned_by: "workers-ai" }] });
