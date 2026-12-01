// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Ivar Vong
// kotel in the Worker: live OpenTelemetry traces of a VM's guest servers (js/core/kotel.ts), configured from
// the environment. Off unless KOTEL is "1".
//
//   KOTEL=1                          turn it on (the web kernel at /vm/<id>/http/; /run/ with telemetry.otel, local)
//   OTEL_EXPORTER_OTLP_ENDPOINT      OTLP/HTTP base, e.g. https://otlp.example.com (…/v1/traces is added)
//   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  the full traces URL instead (wins)
//   OTEL_EXPORTER_OTLP_HEADERS       secret: k=v,k2=v2 (URL-encoded values), e.g. authorization=Bearer%20…
//   KOTEL_SAMPLE                     head sampling ratio 0..1 (default 1)
//   KOTEL_SLOW_MS                    always keep requests at least this slow (default 1000)
//   KOTEL_SYSCALL_MS                 slow system call spans (default 10)
//   KOTEL_FILE_MS                    file I/O spans and their paths (default 1)
//   KOTEL_DATA_CAP                   bytes of each socket read/write the kernel copies (default 1024, max 4096)
//   OTEL_RESOURCE_ATTRIBUTES         extra resource attributes, k=v,k2=v2

import type { KotelOptions, KotelTrace } from "../unkernel/js/core/kotel.ts";
import { traceText } from "../unkernel/js/core/kotel.ts";

type E = Record<string, unknown> | undefined;
const str = (env: E, k: string): string | undefined => { const v = env?.[k]; return typeof v === "string" && v.trim() ? v.trim() : undefined; };
const num = (env: E, k: string): number | undefined => { const v = Number(str(env, k)); return Number.isFinite(v) ? v : undefined; };

/** k=v,k2=v2 (OTel's list format, values URL-encoded). */
export function kvList(s: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of (s ?? "").split(",")) {
		const i = part.indexOf("=");
		if (i <= 0) continue;
		try { out[decodeURIComponent(part.slice(0, i).trim()).toLowerCase()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ }
	}
	return out;
}

export function kotelOn(env: unknown): boolean { return str(env as E, "KOTEL") === "1"; }

/** Kotel options from the environment, for the VM `vm`. */
export function kotelOptions(env: unknown, vm: string, extra: Partial<KotelOptions> = {}): KotelOptions {
	const e = env as E;
	const traces = str(e, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
	const res = kvList(str(e, "OTEL_RESOURCE_ATTRIBUTES"));
	return {
		endpoint: traces ?? str(e, "OTEL_EXPORTER_OTLP_ENDPOINT"),
		headers: kvList(str(e, "OTEL_EXPORTER_OTLP_HEADERS")),
		vm,
		resource: res,
		sampleRatio: num(e, "KOTEL_SAMPLE"),
		slowMs: num(e, "KOTEL_SLOW_MS"),
		slowSyscallMs: num(e, "KOTEL_SYSCALL_MS"),
		fileIoMs: num(e, "KOTEL_FILE_MS"),
		dataCap: num(e, "KOTEL_DATA_CAP"),
		...extra,
	};
}

/** What a /run/ with telemetry.otel reports: per-request summaries and the first few trees as text. */
export class TraceLog {
	rows: { trace: string; name: string; status?: number; ms: number; coverage: number; spans: number; queries: number; sqlSpans: number; ops: Record<string, number>; kinds: Record<string, number>; kept: string; t: number }[] = [];
	texts: string[] = [];
	first?: string;
	onFirst?: (text: string) => void;
	constructor(public keepTexts = 5, public comm?: (tgid: number) => string) {}
	add = (t: KotelTrace): void => {
		const sqlSpans = t.spans.filter((s) => s.attrs["db.query.text"] !== undefined).length;
		const ops: Record<string, number> = {}, kinds: Record<string, number> = {};
		for (const s of t.spans) {
			const op = s.attrs["db.operation.name"];
			if (op !== undefined) ops[String(op)] = (ops[String(op)] ?? 0) + 1;
			const k = s === t.root ? "root" : s.attrs["db.system.name"] !== undefined && op !== undefined ? "sql" : s.name.split(" ")[0]!;
			kinds[k] = (kinds[k] ?? 0) + 1;
		}
		this.rows.push({ trace: t.traceId, name: t.root.name, status: t.status, ms: +t.durMs.toFixed(2), coverage: +t.coverage.toFixed(4), spans: t.spans.length, queries: t.queries, sqlSpans, ops, kinds, kept: t.why, t: t.root.start });
		if (this.texts.length < this.keepTexts || (t.queries > 0 && !this.first)) {
			const text = traceText(t, 120, this.comm);
			if (this.texts.length < this.keepTexts) this.texts.push(text);
			if (!this.first && t.queries > 0) { this.first = text; this.onFirst?.(text); }
		}
	};
}
