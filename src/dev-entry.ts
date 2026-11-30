// SPDX-License-Identifier: MIT
// Local cf dev only (dev-local/cloudflare.config.ts): the VM, CI and Platform objects in one Worker; /ci/ is
// served here through the CI platform's routes (as unkernel-ci serves it), everything else by index.ts.
import base from "./index.ts";
import { platformFetch, platformScheduled } from "./platform/routes.ts";
export { VM } from "./index.ts";
export { CI } from "./ci.ts";
export { Platform } from "./platform/registry.ts";

export default {
	fetch(req: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
		if (new URL(req.url).pathname.startsWith("/ci/")) return platformFetch(req, env as never, ctx);
		return base.fetch(req, env as never, ctx);
	},
	scheduled: platformScheduled,
	connect(socket: Socket, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
		return base.connect(socket, env as never, ctx);
	},
};
