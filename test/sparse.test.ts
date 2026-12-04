// SPDX-License-Identifier: MIT
// The sparse checkout's holes: one `knode --uk-sparse` process (tools/knode/knode.c uk_sparse), not a per-file loop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sparseCheckoutCmd } from "../src/ci-server/sparse.ts";

const SRC = new URL("../tools/knode/knode.c", import.meta.url).pathname;

test("sparse checkout: one knode --uk-sparse call, no per-file truncate/touch loop", () => {
	const c = sparseCheckoutCmd("/home/user/w", "k".repeat(64));
	assert.equal(c.match(/knode --uk-sparse/g)?.length, 1);
	assert.match(c, /cd \/home\/user && .*knode --uk-sparse \.uksparse w\/ \.ukref && cd \/home\/user\/w \|\|/);
	assert.doesNotMatch(c, /\btruncate\b|\btouch\b|\bxargs\b|\bwhile\b/);
	assert.ok(readFileSync(new URL("../tools/knode/knode", import.meta.url).pathname).includes("usage: knode --uk-sparse LIST PREFIX REF"), "tools/knode/knode is built from a knode.c with --uk-sparse");
});

// uk_sparse() from knode.c, compiled for this host (the binary itself is aarch64-linux): sizes, REF's mtime, holes, fail closed.
test("knode.c uk_sparse: exact sizes, REF mtime, no data written; bad lines exit 1", (t) => {
	const cc = spawnSync("cc", ["--version"]);
	if (cc.status !== 0) { t.skip("no C compiler"); return; }
	const d = mkdtempSync(join(tmpdir(), "uksparse-"));
	try {
		const fn = /^static int uk_sparse[\s\S]*?\n\}\n/m.exec(readFileSync(SRC, "utf8"));
		assert.ok(fn, "uk_sparse in knode.c");
		const shim = process.platform === "darwin" ? "#define st_atim st_atimespec\n#define st_mtim st_mtimespec\n" : "#define _GNU_SOURCE\n";
		writeFileSync(join(d, "h.c"), `${shim}#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n#include <errno.h>\n#include <fcntl.h>\n#include <limits.h>\n#include <unistd.h>\n#include <sys/stat.h>\n${fn[0]}int main(int c, char **v) { return c == 4 ? uk_sparse(v[1], v[2], v[3]) : 2; }\n`);
		const b = spawnSync("cc", ["-O1", "-o", join(d, "h"), join(d, "h.c")], { encoding: "utf8" });
		assert.equal(b.status, 0, b.stderr);
		mkdirSync(join(d, "w/a/b"), { recursive: true });
		writeFileSync(join(d, "ref"), "");
		utimesSync(join(d, "ref"), 1577934245, 1577934245);
		const run = (list: string) => { writeFileSync(join(d, "L"), list); return spawnSync(join(d, "h"), ["L", "w/", "ref"], { cwd: d, encoding: "utf8" }).status; };
		assert.equal(run("20000\ta/b/x.png\n5\ta/y.json\n0\tz\n"), 0);
		for (const [p, n] of [["a/b/x.png", 20000], ["a/y.json", 5], ["z", 0]] as const) {
			const st = statSync(join(d, "w", p));
			assert.equal(st.size, n, p);
			assert.equal(Math.floor(st.mtimeMs / 1000), 1577934245, p);
		}
		assert.ok(readFileSync(join(d, "w/a/b/x.png")).every((x) => x === 0));
		for (const bad of ["5\t../evil\n", "5\ta/../../evil\n", "5\t/abs\n", "x5\tq\n", "-1\tq\n", "5\t\n", "5\tq", "5 q\n", "5\tmissing/q\n"]) assert.equal(run(bad), 1, JSON.stringify(bad));
	} finally { rmSync(d, { recursive: true, force: true }); }
});
