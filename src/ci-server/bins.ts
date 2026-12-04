// SPDX-License-Identifier: MIT
// Which commands of a host-materialized node_modules tree can run on knode (host V8) instead of the 64 MiB guest.
import { parseLockfile, plan as lockPlan, type Platform } from "./materialize.ts";

/** The guest image's platform (Alpine, musl, arm64; its `node` shim installs unofficial-builds musl arm64). */
export const GUEST_PLATFORM: Platform = { os: "linux", cpu: "arm64", libc: "musl" };

/** A top-level bin of a lockfile's tree: its JS file (relative to the install directory), and whether it is native
 * (its package has an install script, or a platform-specific optional dependency: esbuild, oxlint), so it needs the guest. */
export type Bin = { file: string; native: boolean };
export function binsOf(lockText: string): Map<string, Bin> {
	const lock = parseLockfile(lockText), out = new Map<string, Bin>();
	for (const b of lockPlan(lock, GUEST_PLATFORM).bins) {
		if (!b.path.startsWith("node_modules/.bin/") || !b.target.startsWith("../")) continue;
		const rel = b.target.slice(3), segs = rel.split("/"), pkg = `node_modules/${segs.slice(0, segs[0]!.startsWith("@") ? 2 : 1).join("/")}`;
		const e = lock.packages[pkg];
		const plat = (d: string) => { const x = lock.packages[`${pkg}/node_modules/${d}`] ?? lock.packages[`node_modules/${d}`]; return x !== undefined && (x.os !== undefined || x.cpu !== undefined); };
		out.set(b.path.slice("node_modules/.bin/".length), { file: `node_modules/${rel}`, native: e === undefined || e.hasInstallScript === true || Object.keys(e.optionalDependencies ?? {}).some(plat) });
	}
	return out;
}
/** A guest task that is one command of a pure-JS bin of its directory's tree (`tsc -p .`, `npx eslint x`, `rollup -c`)
 * runs on knode as `node <bin file> args`; null keeps it in the guest. */
export function binOnKnode(cmd: string, bins: ReadonlyMap<string, Bin>): string | null {
	const m = /^((?:[A-Za-z_][A-Za-z0-9_]*=[^\s'"]*\s+)*)(?:npx\s+)?([A-Za-z0-9@._-]+)(\s[^\n;&|<>`$]*)?$/.exec(cmd);
	const b = m ? bins.get(m[2]!) : undefined;
	return m && b && !b.native ? `${m[1]}node ${b.file}${m[3] ?? ""}` : null;
}

