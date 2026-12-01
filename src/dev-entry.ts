// SPDX-License-Identifier: MIT
// Local cf dev only (dev-local/cloudflare.config.ts): the VM, CI and Platform objects in one Worker; /ci/ is
// served here through the CI platform's routes (as unkernel-ci serves it), everything else by index.ts.
import base from "./index.ts";
import { platformFetch, platformScheduled } from "./platform/routes.ts";
export { VM, GitMirror } from "./index.ts";
export { CI } from "./ci.ts";
export { Platform } from "./platform/registry.ts";

export default {
	async fetch(req: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
		// Local only: PUT /dev/r2/<key> writes the local R2 simulation (seeding goldens for the sweeps), behind RUN_TOKEN.
		const u = new URL(req.url);
		if (u.pathname.startsWith("/dev/r2/") && req.method === "PUT") {
			if (!env.RUN_TOKEN || req.headers.get("authorization") !== `Bearer ${env.RUN_TOKEN}`) return new Response("unauthorized\n", { status: 401 });
			const o = await (env.GOLDEN as R2Bucket).put(u.pathname.slice("/dev/r2/".length), await req.arrayBuffer());
			return Response.json({ key: o?.key, size: o?.size });
		}
		if (new URL(req.url).pathname.startsWith("/ci/")) return platformFetch(req, env as never, ctx);
		return base.fetch(req, env as never, ctx);
	},
	scheduled: platformScheduled,
	connect(socket: Socket, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
		return base.connect(socket, env as never, ctx);
	},
};
