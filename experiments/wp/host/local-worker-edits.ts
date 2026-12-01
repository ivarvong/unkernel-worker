// Local-only harness edits in the wp copy of cf-worker/src/index.ts (not for prod), 2026-11-29:
// 1. RELEASE: https://github.com/pithings/unkernel/releases/download/v0.2.0-261127-3b71fa5 (mirror.unkernel.dev answers 403)
// 2. POST /run/ accepts outMax (passed to selftest opts)
// 3. The /disk route below (golden import/export and wipe for the local sweep)
		// LOCAL wp harness only: /disk/<vm> info, /disk/<vm>/export/<name>, /disk/<vm>/import/<name> (golden.ts via the VM RPCs).
		const dm = /^\/disk\/([A-Za-z0-9_-]{1,64})(?:\/(export|import|wipe)(?:\/([A-Za-z0-9_.-]{1,64}))?)?$/.exec(url.pathname);
		if (dm) {
			if (!env.RUN_TOKEN) return new Response("not found\n", { status: 404 });
			if (!sameToken(req.headers.get("authorization") ?? "", `Bearer ${env.RUN_TOKEN}`)) return new Response("unauthorized\n", { status: 401 });
			const stub = ns.get(ns.idFromName(`run-${dm[1]}`)) as unknown as { diskInfo(): Promise<object>; diskExport(n: string, r?: boolean): Promise<object>; diskImport(n: string): Promise<object>; diskWipe(): Promise<object> };
			const r = !dm[2] ? await stub.diskInfo() : dm[2] === "wipe" ? await stub.diskWipe() : dm[2] === "export" ? await stub.diskExport(dm[3]!, true) : await stub.diskImport(dm[3]!);
			return Response.json(r);
		}
		// /job/<vm>[/<id>]: long jobs with save-and-resume across invocations (job.ts). Behind RUN_TOKEN.
