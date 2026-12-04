// SPDX-License-Identifier: MIT
// knode dependency overlay: a host-materialized node_modules tree (src/ci-server/run.ts depPacks) answered on the host
// from its CheckoutCache manifest, so the guest never holds it on disk. KNODE_DEPS=<id>@<dir>[,<id>@<dir>...] says
// <dir>/node_modules is the tree <id> (64 hex). stat, lstat, readdir and realpath come from the manifest; a file's bytes
// are a CheckoutCache marker (the Loader isolate reads the pack) or one range read (host-side module sources).
// Only a tree whose symlinks all stay inside its node_modules is served this way (depPacks checks; so does this).

/** path (relative to the install dir, "node_modules/...") -> [pack, offset, length, mode]; pack "" is a file too large
 * to pack (it stats; a read is EFBIG). */
export type DepManifest = { tree: string; mtime: number; files: Record<string, [string, number, number, number?]>; links?: Record<string, string>; dirs?: readonly string[] };
export type DirEntry = [type: "f" | "d" | "l", name: string];
type Node = { k: "f"; e: [string, number, number, number?]; ino: number } | { k: "l"; target: string; ino: number } | { k: "d"; kids: DirEntry[]; ino: number };

const S_IFREG = 0o100000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, DEV = 0x4b4e, HOPS = 40;
const norm = (p: string): string => { const o: string[] = []; for (const x of p.split("/")) { if (!x || x === ".") continue; if (x === "..") o.pop(); else o.push(x); } return o.join("/"); };
const dirOf = (r: string): string => r.slice(0, Math.max(0, r.lastIndexOf("/")));

export type DepSpec = { id: string; dir: string };
/** KNODE_DEPS, at most 8 trees; anything malformed is an error (the task fails rather than read a wrong tree). */
export function parseDeps(v: string | undefined): DepSpec[] | string {
	if (!v) return [];
	const xs = v.split(",");
	if (xs.length > 8) return "KNODE_DEPS: at most 8 trees";
	const out: DepSpec[] = [];
	for (const x of xs) { const m = /^([0-9a-f]{64})@(\/[^\0,]*)$/.exec(x); if (!m) return `KNODE_DEPS: ${x.slice(0, 100)}: want <64 hex>@/<dir>`; out.push({ id: m[1]!, dir: "/" + norm(m[2]!) }); }
	return out;
}

/** Why this manifest cannot be served as an overlay (a symlink leaving node_modules, a path outside it), or null. */
export function overlayProblem(man: Pick<DepManifest, "files" | "links" | "dirs">): string | null {
	for (const p of [...Object.keys(man.files), ...Object.keys(man.links ?? {}), ...(man.dirs ?? [])]) if (!(p === "node_modules" || p.startsWith("node_modules/")) || norm(p) !== p) return `path outside node_modules: ${p.slice(0, 200)}`;
	for (const [p, t] of Object.entries(man.links ?? {})) { const r = t.startsWith("/") ? "" : norm(dirOf(p) + "/" + t); if (!r.startsWith("node_modules/")) return `symlink ${p} -> ${t} leaves node_modules`; }
	return null;
}

export class Overlay {
	readonly id: string; readonly root: string; readonly mtime: number;
	#n = new Map<string, Node>();
	constructor(spec: DepSpec, man: DepManifest) {
		const bad = overlayProblem(man);
		if (bad) throw new Error(`overlay ${spec.id}: ${bad}`);
		this.id = spec.id; this.root = spec.dir; this.mtime = man.mtime;
		let ino = 1;
		const dir = (r: string): Extract<Node, { k: "d" }> => {
			const have = this.#n.get(r);
			if (have) { if (have.k !== "d") throw new Error(`overlay ${spec.id}: ${r} is a file and a directory`); return have; }
			const d: Extract<Node, { k: "d" }> = { k: "d", kids: [], ino: ino++ };
			this.#n.set(r, d);
			if (r !== "node_modules") dir(dirOf(r)).kids.push(["d", r.slice(r.lastIndexOf("/") + 1)]);
			return d;
		};
		dir("node_modules");
		for (const r of [...(man.dirs ?? [])].sort()) dir(r);
		const leaf = (r: string, x: Node, t: "f" | "l") => { if (this.#n.has(r)) throw new Error(`overlay ${spec.id}: ${r} twice`); dir(dirOf(r)).kids.push([t, r.slice(r.lastIndexOf("/") + 1)]); this.#n.set(r, x); };
		for (const [r, e] of Object.entries(man.files)) leaf(r, { k: "f", e, ino: ino++ }, "f");
		for (const [r, t] of Object.entries(man.links ?? {})) leaf(r, { k: "l", target: t, ino: ino++ }, "l");
		for (const x of this.#n.values()) if (x.k === "d") x.kids.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
	}
	/** Whether this tree answers for an absolute path. */
	covers(p: string): boolean { const nm = this.root === "/" ? "/node_modules" : this.root + "/node_modules"; return p === nm || p.startsWith(nm + "/"); }
	#abs(r: string): string { return (this.root === "/" ? "" : this.root) + "/" + r; }
	/** The tree-relative path `p` names, symlinks followed (the last one only if `follow`), or an errno name. */
	#walk(p: string, follow: boolean): string {
		let parts = norm(p.slice(this.root.length)).split("/"), cur = "", hops = 0;
		for (let i = 0; i < parts.length; i++) {
			const r = cur ? cur + "/" + parts[i] : parts[i]!;
			const x = this.#n.get(r);
			if (!x) return "ENOENT";
			const last = i === parts.length - 1;
			if (x.k === "l" && (!last || follow)) {
				if (++hops > HOPS) return "ELOOP";
				const t = norm(dirOf(r) + "/" + x.target);
				if (!t.startsWith("node_modules")) return "ENOENT";
				parts = [...t.split("/"), ...parts.slice(i + 1)]; cur = ""; i = -1; continue;
			}
			if (x.k === "f" && !last) return "ENOTDIR";
			cur = r;
		}
		return cur;
	}
	#stat(r: string): number[] | string {
		const x = this.#n.get(r);
		if (!x) return "ENOENT";
		const t = this.mtime;
		if (x.k === "d") return [S_IFDIR | 0o755, 4096, t, x.ino, 2, 0, 0, t, t, 8, DEV];
		if (x.k === "l") return [S_IFLNK | 0o777, x.target.length, t, x.ino, 1, 0, 0, t, t, 0, DEV];
		return [S_IFREG | ((x.e[3] ?? 0o644) & 0o7777), x.e[2], t, x.ino, 1, 0, 0, t, t, Math.ceil(x.e[2] / 512), DEV];
	}
	stat(p: string): number[] | string { const r = this.#walk(p, true); return r.startsWith("node_modules") ? this.#stat(r) : r; }
	lstat(p: string): number[] | string { const r = this.#walk(p, false); return r.startsWith("node_modules") ? this.#stat(r) : r; }
	readdir(p: string): DirEntry[] | string { const r = this.#walk(p, true); if (!r.startsWith("node_modules")) return r; const x = this.#n.get(r)!; return x.k === "d" ? x.kids : "ENOTDIR"; }
	realpath(p: string): string { const r = this.#walk(p, true); return r.startsWith("node_modules") ? this.#abs(r) : r; }
	/** A file's pack entry, or an errno name. */
	file(p: string): [string, number, number] | string { const r = this.#walk(p, true); if (!r.startsWith("node_modules")) return r; const x = this.#n.get(r)!; return x.k === "f" ? (x.e[0] === "" ? "EFBIG" : [x.e[0], x.e[1], x.e[2]]) : x.k === "d" ? "EISDIR" : "EIO"; }
}
