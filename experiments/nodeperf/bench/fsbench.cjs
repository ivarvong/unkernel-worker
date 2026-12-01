// fs-heavy: read and stat every file under a tree, then write a summary file
const fs = require("fs"), path = require("path");
const root = process.argv[2] || "/usr/lib/node_modules/npm/lib";
let files = 0, bytes = 0;
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) { files++; bytes += fs.readFileSync(p).length; fs.statSync(p); } } })(root);
fs.writeFileSync("/tmp/fsbench.out", `${files} ${bytes}\n`);
console.log(files, bytes, fs.readFileSync("/tmp/fsbench.out", "utf8").trim());
