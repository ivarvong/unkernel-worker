// SPDX-License-Identifier: MIT
// HTTP routes and the cron of the CI platform, in front of ci.ts's own /ci/ routes (which it falls through to).
//
// Everything needs `Authorization: Bearer <RUN_TOKEN>`; the token is never accepted in a URL (security review,
// drops/sec). Pages take a read-only view key instead, `?v=HMAC(RUN_TOKEN, "view:" + scope)`, scoped to one run
// ("p-..."), one repo's list ("repo:owner/name") or the index ("index", which also signs the links it shows);
// GET /ci/ui/links (bearer) prints them. Pages are sent with a strict CSP, no-referrer, nosniff and no-store.
// A rerun from a page is a POST whose body carries the token (a password field), never the URL.
//   POST /ci/run {repo: "owner/name", sha?, shards?, only?: [names or globs], config?: {...}}
//                                                             a platform run (a body with `jobs` is ci.ts's raw API);
//                                                             `config` tries a pipeline config without committing it
//   GET  /ci/runs[?repo=]   GET /ci/runs/<id>   POST /ci/runs/<id>/rerun {jobs?: [names], failed?: true}   POST /ci/runs/<id>/cancel
//   GET  /ci/plan?repo=&sha=[&only=]                          the config, cache key and generated jobs, nothing started
//   GET  /ci/agreement[?repo=]   GET /ci/repos   POST /ci/repos/<owner>/<name> {autorun?, branch?, forget?}   POST /ci/poll
//   GET  /ci/goldens   POST /ci/goldens/adopt {name, repo, key}   GET /ci/events
//   GET  /ci/health (without a token: {ok} only)
//   GET  /ci/gc[?maxAgeDays=&logDays=&format=json]  dry run;  POST /ci/gc {execute: true} deletes only with GC_EXECUTE=1
//   POST /ci/gc/foreign {inventory}   GET /ci/gc/ids?names=a,b (ids in the PROD_VM namespace, for inventories)
//   PUT|DELETE /ci/secrets/<owner>/<name>/<NAME>   GET /ci/secrets/<owner>/<name> (names only)
//   GET  /ci/blob/<logs/run/...>[?v=<that run's key>]         a stored log or artifact
//   GET  /ci/ui[...]?v=  GET /ci/ui/links                     the pages (ui.ts)
import { ciFetch } from "../ci.ts";
import { gcExecute, gcPlan, planForeign, totals, type PoolRec } from "./gc.ts";
import { hmac, type Platform, type PlatformEnv } from "./registry.ts";
import { agreementPage, gcPage, homePage, repoPage, runPage, useKeys, type Keys } from "./ui.ts";

type NS = { idFromName(n: string): DurableObjectId; get(id: DurableObjectId): unknown };
interface Env extends PlatformEnv { PROD_VM?: NS }

function same(a: string, b: string): boolean {
	const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
	let d = x.length ^ y.length;
	for (let i = 0; i < x.length; i++) d |= x[i]! ^ (y[i % (y.length || 1)] ?? 0);
	return d === 0;
}

const platform = (ctx: ExecutionContext) => {
	const ns = (ctx as unknown as { exports: { Platform: NS } }).exports.Platform;
	return ns.get(ns.idFromName("platform")) as unknown as Platform;
};
const json = (v: unknown, status = 200) => Response.json(v, { status });
// Job output in a page is the tested code's: no script, no subresources, no framing, forms only to us, no Referer.
const PAGE_HEADERS = {
	"content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
	"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const html = (s: string) => new Response(s, { headers: PAGE_HEADERS });

/** View keys for the pages: the index key, and the keys of the runs, repos and CI runs a page links to. */
async function keys(token: string, runs: string[], repos: string[], ciRuns: string[] = []): Promise<Keys> {
	const m = new Map<string, string>();
	for (const s of ["index", ...runs, ...repos.map((r) => `repo:${r}`)]) m.set(s, await hmac(token, `view:${s}`));
	for (const c of ciRuns) m.set(c, await hmac(token, `view:${c}`)); // ci.ts viewKey: the same HMAC
	return { index: m.get("index")!, run: (id) => m.get(id) ?? "", repo: (r) => m.get(`repo:${r}`) ?? "", ci: (c) => m.get(c) ?? "" };
}

async function sizeOf(env: Env, vm: string): Promise<number | null> {
	const ns = env.VM as NS | undefined;
	if (!ns) return null;
	try {
		const r = await (ns.get(ns.idFromName(`run-${vm}`)) as { diskInfo(): Promise<Record<string, unknown>> }).diskInfo();
		return typeof r.databaseSize === "number" ? r.databaseSize : null;
	} catch { return null; }
}

export async function platformFetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(req.url);
	const parts = url.pathname.split("/").filter(Boolean); // ["ci", ...]
	if (parts[0] !== "ci" || !env.RUN_TOKEN) return ciFetch(req, env, ctx);
	const p = platform(ctx);

	const bearer = same(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`);
	const v = url.searchParams.get("v") ?? "";
	const viewOk = async (scope: string) => !!v && same(v, await hmac(env.RUN_TOKEN!, `view:${scope}`));
	if (parts[1] === "health" && !bearer) { const h = await p.health(); return json({ ok: h.ok }); }
	// What a view key may read: GET pages and blobs of its scope.
	let viewer = false;
	if (!bearer && req.method === "GET") {
		if (parts[1] === "ui" && parts.length === 2) viewer = await viewOk("index");
		else if (parts[1] === "ui" && parts[2] === "agreement") viewer = await viewOk("index");
		else if (parts[1] === "ui" && parts[2] === "repo" && parts.length === 5) viewer = (await viewOk(`repo:${parts[3]}/${parts[4]}`)) || (await viewOk("index"));
		else if (parts[1] === "ui" && parts[2] === "run" && parts.length === 4) viewer = await viewOk(parts[3]!);
		else if (parts[1] === "blob" && parts[2] === "logs" && parts[3]) viewer = await viewOk(parts[3]);
	}
	// A page's rerun form: the token comes in the POST body.
	let formToken = false;
	if (!bearer && req.method === "POST" && parts[1] === "ui" && parts[4] === "rerun") {
		const f = await req.clone().formData().catch(() => null);
		formToken = !!f && same(String(f.get("token") ?? ""), env.RUN_TOKEN);
	}
	const isCiRoute = parts[1] && /^r-[a-z0-9-]{1,40}$/.test(parts[1]);
	if (!bearer && !viewer && !formToken) return isCiRoute ? ciFetch(req, env, ctx) /* ci.ts's own view keys */ : new Response("unauthorized\n", { status: 401 });

	try {
		// ---- pages
		if (parts[1] === "ui") {
			if (parts.length === 2) {
				const [repos, runs, events, health] = await Promise.all([p.repos(), p.listRuns(undefined, 40), p.events(40), p.health()]);
				useKeys(await keys(env.RUN_TOKEN, runs.map((r) => String(r.id)), repos.map((r) => String(r.repo))));
				return html(homePage(repos, runs, viewer ? [] : events, health));
			}
			if (parts[2] === "links" && bearer) {
				const base = `${url.origin}/ci/ui`, k = await keys(env.RUN_TOKEN, [], (await p.repos()).map((r) => String(r.repo)));
				return json({ index: `${base}?v=${k.index}`, agreement: `${base}/agreement?v=${k.index}`, repos: Object.fromEntries((await p.repos()).map((r) => [r.repo, `${base}/repo/${r.repo}?v=${k.repo(String(r.repo))}`])) });
			}
			if (parts[2] === "repo" && parts.length === 5) {
				const runs = await p.listRuns(`${parts[3]}/${parts[4]}`, 100);
				useKeys(await keys(env.RUN_TOKEN, runs.map((r) => String(r.id)), [`${parts[3]}/${parts[4]}`]));
				return html(repoPage(`${parts[3]}/${parts[4]}`, runs));
			}
			if (parts[2] === "agreement") {
				const a = await p.agreement(url.searchParams.get("repo") ?? undefined);
				useKeys(await keys(env.RUN_TOKEN, (a.table as Array<{ id: string }>).map((r) => r.id), []));
				return html(agreementPage(a));
			}
			if (parts[2] === "run" && parts[3]) {
				if (parts[4] === "rerun" && req.method === "POST") {
					const f = await req.formData();
					const r = f.get("failed") ? await p.rerun(parts[3], { failed: true }) : await p.rerun(parts[3], { jobs: [String(f.get("job") ?? "")] });
					if (r.error) return new Response(`rerun refused: ${r.error}\n`, { status: 409 });
					return new Response(null, { status: 303, headers: { location: `/ci/ui/run/${parts[3]}?v=${await hmac(env.RUN_TOKEN, `view:${parts[3]}`)}`, "referrer-policy": "no-referrer" } });
				}
				const rv = await p.view(parts[3]);
				if (rv.error) return new Response("no such run\n", { status: 404 });
				useKeys(await keys(env.RUN_TOKEN, [parts[3]], [String(rv.repo)], (rv.ciRuns as Array<{ ciRun: string }>).map((c) => c.ciRun)));
				return html(runPage(rv));
			}
		}
		// ---- API (bearer only, except a stored blob for its run's view key)
		if (!bearer && !(viewer && parts[1] === "blob")) return new Response("unauthorized\n", { status: 401 });
		if (parts[1] === "run" && parts.length === 2 && req.method === "POST") {
			const body = await req.clone().json().catch(() => null) as Record<string, unknown> | null;
			if (!body) return new Response("bad JSON\n", { status: 400 });
			if (Array.isArray(body.jobs)) return ciFetch(req, env, ctx); // ci.ts's raw API
			const repo = String(body.repo ?? "").replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
			const shards = body.shards === undefined ? undefined : Number(body.shards);
			if (shards !== undefined && !(Number.isInteger(shards) && shards >= 1)) return json({ error: "shards: a positive integer" }, 400);
			const only = Array.isArray(body.only) ? body.only.map(String) : undefined;
			const r = await p.enqueue(repo, String(body.sha ?? "main"), "manual", { shards, only, config: body.config });
			return json({ ...r, ui: r.id ? `/ci/ui/run/${r.id}` : undefined }, r.error ? 400 : 202);
		}
		if (parts[1] === "runs") {
			if (parts.length === 2) return json(await p.listRuns(url.searchParams.get("repo") ?? undefined, Number(url.searchParams.get("limit")) || 50));
			const id = parts[2]!;
			if (parts[3] === "rerun" && req.method === "POST") { const b = await req.json().catch(() => ({})) as { jobs?: string[]; failed?: boolean }; const r = await p.rerun(id, b); return json(r, r.error ? 409 : 202); }
			if (parts[3] === "cancel" && req.method === "POST") return json(await p.cancelRun(id));
			const v = await p.view(id);
			return json(v, v.error ? 404 : 200);
		}
		if (parts[1] === "plan") {
			const repo = url.searchParams.get("repo") ?? "", sha = url.searchParams.get("sha") ?? "";
			if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha)) return json({ error: "repo=owner/name&sha=<40 hex>" }, 400);
			const r = await p.plan(repo, sha, null, url.searchParams.get("only")?.split(",") ?? null);
			return json({ source: r.source, cacheKey: r.key, keyFiles: r.keyFiles, jobs: r.jobs.length, viaJobApi: r.jobs.filter((j) => j.mode === "job").length, list: r.jobs, config: r.config });
		}
		if (parts[1] === "agreement") return json(await p.agreement(url.searchParams.get("repo") ?? undefined));
		if (parts[1] === "repos") {
			if (parts.length === 4 && req.method === "POST") return json(await p.setRepo(`${parts[2]}/${parts[3]}`, await req.json().catch(() => ({})) as { autorun?: boolean; branch?: string; forget?: boolean }));
			return json(await p.repos());
		}
		if (parts[1] === "poll" && req.method === "POST") return json(await p.cron());
		if (parts[1] === "goldens") {
			if (parts[2] === "adopt" && req.method === "POST") { const b = await req.json() as { name: string; repo: string; key: string }; return json(await p.adoptGolden(b.name, b.repo, b.key)); }
			if (parts.length === 2) return json(await p.goldens());
		}
		if (parts[1] === "events") return json(await p.events(Number(url.searchParams.get("limit")) || 100));
		if (parts[1] === "health") return json(await p.health());
		if (parts[1] === "secrets" && parts.length >= 4) {
			const repo = `${parts[2]}/${parts[3]}`;
			if (parts.length === 4 && req.method === "GET") return json(await p.listSecrets(repo));
			if (parts.length === 5 && req.method === "PUT") return json(await p.setSecret(repo, parts[4]!, await req.text()));
			if (parts.length === 5 && req.method === "DELETE") return json(await p.setSecret(repo, parts[4]!, null));
		}
		if (parts[1] === "blob" && parts[2] === "logs") {
			const key = parts.slice(2).join("/");
			if (!env.GOLDEN || !(await p.blobAllowed(key))) return new Response("not found\n", { status: 404 });
			const o = await env.GOLDEN.get(key);
			if (!o) return new Response("gone\n", { status: 404 });
			const isLog = key.endsWith(".log");
			return new Response(o.body, { headers: { "content-type": isLog ? "text/plain; charset=utf-8" : "application/gzip", "content-disposition": isLog ? "inline" : `attachment; filename="${parts.slice(3).join("_")}"`, "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; sandbox" } });
		}
		if (parts[1] === "gc") {
			if (parts[2] === "ids") {
				if (!env.PROD_VM) return json({ error: "no PROD_VM binding" }, 404);
				const names = (url.searchParams.get("names") ?? "").split(",").filter(Boolean).slice(0, 2000);
				return json(Object.fromEntries(names.map((n) => [n, env.PROD_VM!.idFromName(n).toString()])));
			}
			if (parts[2] === "foreign" && req.method === "POST") {
				const b = await req.json() as { inventory: Parameters<typeof planForeign>[0]; maxAgeDays?: number };
				const items = planForeign(b.inventory, { maxAgeDays: b.maxAgeDays });
				return json({ dryRun: true, items, totals: totals(items) });
			}
			const opts = { maxAgeDays: Number(url.searchParams.get("maxAgeDays")) || undefined, logDays: Number(url.searchParams.get("logDays")) || undefined };
			const st = await p.gcState();
			const plan = await gcPlan(st as never as { pools: PoolRec[]; current: Record<string, string>; goldens: Array<Record<string, unknown>>; activeGoldens: unknown[]; runs: Array<Record<string, unknown>>; busyPools: unknown[] }, env.GOLDEN, (vm) => sizeOf(env, vm), opts);
			if (req.method === "POST") {
				const b = await req.json().catch(() => ({})) as { execute?: boolean };
				if (b.execute) {
					if (env.GC_EXECUTE !== "1") return json({ error: "GC_EXECUTE is not 1 on this Worker: dry run only", ...plan, executed: false }, 403);
					const ns = env.VM as NS;
					const done = await gcExecute(plan.items, env.GOLDEN, async (vm) => (ns.get(ns.idFromName(`run-${vm}`)) as { diskWipe(): Promise<Record<string, unknown>> }).diskWipe());
					return json({ ...plan, executed: true, done });
				}
			}
			if (url.searchParams.get("format") === "json" || req.headers.get("accept")?.includes("application/json")) return json({ dryRun: true, ...plan });
			useKeys(await keys(env.RUN_TOKEN, [], []));
			return html(gcPage({ ...plan, executed: false }));
		}
	} catch (e) {
		return json({ error: String((e as Error).message ?? e) }, 500);
	}
	return ciFetch(req, env, ctx);
}

export async function platformScheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
	ctx.waitUntil(platform(ctx).cron(controller.scheduledTime).then(() => undefined));
}
