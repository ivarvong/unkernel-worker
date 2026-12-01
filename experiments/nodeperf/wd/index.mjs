import { run } from "./micro.mjs";
import { handle } from "./handler.mjs";
import FMICRO from "./fmicro.txt";
import EMICRO from "./emicro.txt";
export default {
	async fetch(req, env) {
		const u = new URL(req.url);
		const scale = Number(u.searchParams.get("scale") ?? 1);
		if (u.pathname === "/noop") return new Response("ok");
		if (u.pathname === "/micro") return Response.json(run(scale));
		if (u.pathname.startsWith("/api/items/")) return Response.json(handle(u.pathname.slice(11), Object.fromEntries(u.searchParams)));
		if (u.pathname === "/rpc") {
			const id = "rpc" + (u.searchParams.get("id") ?? "");
			const w = env.LOADER.get(id, () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": `import { WorkerEntrypoint } from "cloudflare:workers"; import { run } from "./m.js"; export default class extends WorkerEntrypoint { async go(x) { return run(1); } };`, "m.js": EMICRO }, globalOutbound: null }));
			const arg = u.searchParams.get("arg") === "buf" ? { b: new Uint8Array(1 << 16), c: [new Uint8Array(10)] } : { b: 1 };
			return Response.json(await w.getEntrypoint().go(arg));
		}
		if (u.pathname === "/ab") {
			const form = u.searchParams.get("form"), id = "ab-" + form + (u.searchParams.get("id") ?? "");
			const body = FMICRO.slice(FMICRO.indexOf("{") + 1, FMICRO.lastIndexOf("}"));
			if (form === "esmf" || form === "cjss") {
				const mod = form === "esmf" ? { js: "export default async function (exports, __r, __knode_imp, __knode_meta, module) {" + body + "}" } : { cjs: "module.exports = function (exports, __r, __knode_imp, __knode_meta, module) {" + body + "};" };
				const modules2 = { "main.js": `import f from "./m.${form === "esmf" ? "js" : "cjs"}"; export default { async fetch(req) { const ex = {}; await f(ex, null, null, {}, { exports: ex }); return Response.json(ex.run(1)); } };`, [form === "esmf" ? "m.js" : "m.cjs"]: mod };
				const w2 = env.LOADER.get(id, () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: modules2, globalOutbound: null }));
				return w2.getEntrypoint().fetch(req);
			}
			const modules = form === "esm" ? { "main.js": `import { run } from "./micro.js"; export default { fetch(req) { const s = Number(new URL(req.url).searchParams.get("scale") ?? 1); return Response.json(run(s)); } };`, "micro.js": EMICRO }
				: { "main.js": `import f from "./m.cjs"; export default { async fetch(req) { const s = Number(new URL(req.url).searchParams.get("scale") ?? 1); const ex = {}; await f(ex, null, null, {}, { exports: ex }); return Response.json(ex.run(s)); } };`, "m.cjs": { cjs: FMICRO } };
			const w = env.LOADER.get(id, () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules, globalOutbound: null }));
			return w.getEntrypoint().fetch(req);
		}
		if (u.pathname === "/loader/micro") {
			const w = env.LOADER.get(u.searchParams.get("id") ?? "m1", () => ({ compatibilityDate: "2026-11-23", compatibilityFlags: ["nodejs_compat"], mainModule: "main.js", modules: { "main.js": `import { run } from "./micro.js"; export default { fetch(req) { const s = Number(new URL(req.url).searchParams.get("scale") ?? 1); return Response.json(run(s)); } };`, "micro.js": "const __name = (f) => f;\nexport " + run.toString() }, globalOutbound: null }));
			return w.getEntrypoint().fetch(req);
		}
		return new Response("?", { status: 404 });
	},
};
