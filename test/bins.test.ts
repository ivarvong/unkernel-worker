// node --test test/bins.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { binOnKnode, binsOf } from "../src/ci-server/bins.ts";

const lock = JSON.stringify({
	lockfileVersion: 3,
	packages: {
		"": { name: "x", devDependencies: { typescript: "5", oxlint: "1", esbuild: "0", "@scope/tool": "1" } },
		"node_modules/typescript": { version: "5.9.3", resolved: "https://r/t.tgz", integrity: "sha512-AA==", dev: true, bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } },
		"node_modules/oxlint": { version: "1", resolved: "https://r/o.tgz", integrity: "sha512-AA==", dev: true, bin: { oxlint: "bin/oxlint" }, optionalDependencies: { "@oxlint/linux-arm64-musl": "1" } },
		"node_modules/@oxlint/linux-arm64-musl": { version: "1", resolved: "https://r/om.tgz", integrity: "sha512-AA==", dev: true, optional: true, os: ["linux"], cpu: ["arm64"], libc: ["musl"] },
		"node_modules/esbuild": { version: "0", resolved: "https://r/e.tgz", integrity: "sha512-AA==", dev: true, hasInstallScript: true, bin: { esbuild: "bin/esbuild" } },
		"node_modules/@scope/tool": { version: "1", resolved: "https://r/s.tgz", integrity: "sha512-AA==", dev: true, bin: { stool: "cli.js" } },
	},
});

test("binsOf: pure-JS bins vs native (platform optional dep, install script)", () => {
	const b = binsOf(lock);
	assert.deepEqual(b.get("tsc"), { file: "node_modules/typescript/bin/tsc", native: false });
	assert.deepEqual(b.get("stool"), { file: "node_modules/@scope/tool/cli.js", native: false });
	assert.equal(b.get("oxlint")?.native, true);
	assert.equal(b.get("esbuild")?.native, true);
});

test("binOnKnode: one plain bin command only", () => {
	const b = binsOf(lock);
	assert.equal(binOnKnode("tsc", b), "node node_modules/typescript/bin/tsc");
	assert.equal(binOnKnode("tsc -p .", b), "node node_modules/typescript/bin/tsc -p .");
	assert.equal(binOnKnode("npx stool a b", b), "node node_modules/@scope/tool/cli.js a b");
	assert.equal(binOnKnode("FOO=1 tsc --noEmit", b), "FOO=1 node node_modules/typescript/bin/tsc --noEmit");
	assert.equal(binOnKnode("oxlint src", b), null);
	assert.equal(binOnKnode("esbuild x", b), null);
	assert.equal(binOnKnode("tsc && echo", b), null);
	assert.equal(binOnKnode("tsc | tee x", b), null);
	assert.equal(binOnKnode("missing x", b), null);
	assert.equal(binOnKnode("set -e\ntsc", b), null);
});
