// SPDX-License-Identifier: MIT
// Local cf dev only (dev-local/cloudflare.config.ts): the VM, CI, Platform and CI-server objects in one Worker.
// The CI server's routes (POST /ci/runs, /ci/runs/<r-…-8 hex>[/events|/jobs/<job>/log]) are served by index.ts; the
// rest of /ci/ by the CI platform's routes (as unkernel-ci serves it); everything else by index.ts.
import base, { CI_SERVER_PATH } from "./index.ts";
import { platformFetch, platformScheduled } from "./platform/routes.ts";
export { VM, WasmHost, CIRun, JobMemo, MemoLookup, CheckoutCache, DepCache } from "./index.ts";
export { CI } from "./ci.ts";
export { Platform } from "./platform/registry.ts";

/** A CI-server request: POST /ci/runs (start a run) or a CI-server run id's routes. GET /ci/runs (list) is the platform's. */
const ciServer = (req: Request, path: string): boolean => {
	const m = CI_SERVER_PATH.exec(path);
	return m !== null && (m[1] !== undefined || req.method === "POST");
};

export default {
	async fetch(req: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
		// Local only: PUT /dev/r2/<key> writes the local R2 simulation (seeding goldens for the sweeps), behind RUN_TOKEN.
		const u = new URL(req.url);
		if (u.pathname.startsWith("/dev/r2/") && req.method === "PUT") {
			if (!env.RUN_TOKEN || req.headers.get("authorization") !== `Bearer ${env.RUN_TOKEN}`) return new Response("unauthorized\n", { status: 401 });
			const o = await (env.GOLDEN as R2Bucket).put(u.pathname.slice("/dev/r2/".length), await req.arrayBuffer());
			return Response.json({ key: o?.key, size: o?.size });
		}
		if (u.pathname.startsWith("/ci/") && !ciServer(req, u.pathname)) return platformFetch(req, env as never, ctx);
		return base.fetch(req, env as never, ctx);
	},
	scheduled: platformScheduled,
	connect(socket: Socket, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
		return base.connect(socket, env as never, ctx);
	},
};
