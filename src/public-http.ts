// SPDX-License-Identifier: MIT
// The public (unauthenticated) face of a guest HTTP server: /vm/<vm>/http<path> (docs/fastapi/README.md). One
// declared table per public VM says which method + path is allowed and how its successful response may be cached;
// everything else is 401. Pure (no Workers APIs beyond Headers/Request/Response), so test/public-http.test.ts runs it
// under plain Node.

import { UK_PREFIX } from "./headers.ts";

/** A path under /vm/<vm>/http: always starts with "/", query string excluded. */
export type PublicPath = string & { readonly __brand: "PublicPath" };
export function publicPath(afterPrefix: string): PublicPath {
	return (afterPrefix.startsWith("/") ? afterPrefix : `/${afterPrefix}`) as PublicPath;
}

export type PublicMethod = "GET" | "HEAD" | "POST";
/**
 * How a 2xx response of a route is cached by Workers Caching in front of PublicFastApi:
 * - "static": public, max-age=300 (the same bytes until the app changes: /docs, /openapi.json)
 * - "data":   public, max-age=0, must-revalidate (stale at once: concurrent identical GETs collapse, nothing is reused)
 * - "none":   not routed through the cache at all (POSTs, the HTML index, /redoc)
 * Non-2xx answers are always no-store.
 */
export type CacheClass = "static" | "data" | "none";

export interface PublicRoute { readonly method: PublicMethod; readonly path: RegExp; readonly cache: CacheClass }
export interface PublicHttpPolicy { readonly routes: readonly PublicRoute[]; readonly bodyMax: number }

const getHead = (path: RegExp, cache: CacheClass): PublicRoute[] => [{ method: "GET", path, cache }, { method: "HEAD", path, cache }];

/** The FastAPI demo (guest/fastapi/app.py): index, health, items, Swagger UI and its OpenAPI document. Not /_sys. */
export const FASTAPI_PUBLIC: PublicHttpPolicy = {
	bodyMax: 4096,
	routes: [
		...getHead(/^\/$/, "none"),
		...getHead(/^\/health$/, "data"),
		...getHead(/^\/items$/, "data"), // ?limit= is part of the cache key (the full URL)
		...getHead(/^\/items\/[0-9]{1,18}$/, "data"),
		...getHead(/^\/docs$/, "static"),
		...getHead(/^\/redoc$/, "none"),
		...getHead(/^\/openapi\.json$/, "static"),
		{ method: "POST", path: /^\/items$/, cache: "none" },
	],
};

/** The public VMs. Any other VM id has no public face. */
export const PUBLIC_HTTP: Readonly<Record<string, PublicHttpPolicy>> = { fastapi: FASTAPI_PUBLIC };

export function publicPolicy(vm: string): PublicHttpPolicy | undefined {
	return Object.hasOwn(PUBLIC_HTTP, vm) ? PUBLIC_HTTP[vm] : undefined;
}

export function matchPublic(pol: PublicHttpPolicy, method: string, path: PublicPath): PublicRoute | undefined {
	return pol.routes.find((r) => r.method === method && r.path.test(path));
}

/** Cache-Control for a response of `route` with `status`. */
export function cacheControl(cache: CacheClass, status: number): string {
	if (status < 200 || status >= 300) return "no-store";
	return cache === "static" ? "public, max-age=300" : cache === "data" ? "public, max-age=0, must-revalidate" : "no-store";
}

/** Request headers a public caller may not send through: credentials, cookies, trace context, and the x-uk-* namespace the Worker and DO use among themselves. */
export function sanitizeHeaders(from: Headers): Headers {
	const h = new Headers(from);
	for (const k of ["authorization", "cookie", "traceparent", "tracestate"]) h.delete(k);
	for (const k of Array.from(h.keys())) if (k.startsWith(UK_PREFIX)) h.delete(k); // delete while iterating: copy the keys
	return h;
}

export type BodyCheck = { ok: true } | { ok: false; status: 411 | 413; message: string };
/** A public POST body must declare its length, and both the declared and the read length are capped. */
export function checkDeclaredBody(contentLength: string | null, bodyMax: number): BodyCheck {
	if (contentLength === null) return { ok: false, status: 411, message: "content-length required\n" };
	if (!(Number(contentLength) <= bodyMax)) return { ok: false, status: 413, message: `request body too large (max ${bodyMax} bytes)\n` };
	return { ok: true };
}

/**
 * The guest's answer as PublicFastApi returns it (a cache fill: Workers Caching sees it only on a miss): status and
 * body passed through unchanged (errors too), set-cookie dropped, Cache-Control from the route, x-cache: MISS.
 */
export function publicResponse(r: Response, cache: CacheClass): Response {
	const h = new Headers(r.headers);
	h.delete("set-cookie");
	h.set("cache-control", cacheControl(cache, r.status));
	h.set("x-cache", "MISS");
	return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
