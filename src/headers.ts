// SPDX-License-Identifier: MIT
// Headers the Worker, the DO and the guest app pass among themselves. All live under one prefix, x-uk-, so the public
// gateway (src/public-http.ts sanitizeHeaders) can drop the whole namespace from callers, and #webFetch drops it
// before the guest. The guest's span header (guest/fastapi/app.py) is the one the guest writes.
export const UK_PREFIX = "x-uk-";
export const UK = {
	/** Worker -> DO: the Worker's Date.now() on arrival (src/otel.ts, /vm/<id>/http and /vm/<id>/web/exec). */
	workerAt: "x-uk-w0",
	/** Worker -> DO: the Worker's entry colo, when PublicFastApi forwards (it has no request.cf of its own). */
	colo: "x-uk-colo",
	/** Worker -> DO: a public request; its trace goes to the public ring (sanitized). */
	public: "x-uk-public",
	/** Guest -> DO: the guest app's spans, JSON [name, start ns, end ns, attrs]; never forwarded to the caller. */
	spans: "x-uk-spans",
	/** DO -> admin caller: traceId,span,start,head of an authenticated traced request. */
	trace: "x-uk-trace",
} as const;
