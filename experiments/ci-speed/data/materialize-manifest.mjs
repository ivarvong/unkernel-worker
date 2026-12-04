// node manifest.mjs <root>  -> sorted lines "type mode path sha256|target" under <root>/node_modules (excl .package-lock.json)
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
const root = process.argv[2];
const out = [];
const walk = (rel) => {
  for (const n of readdirSync(`${root}/${rel}`)) {
    const p = `${rel}/${n}`;
    if (p === "node_modules/.package-lock.json") continue;
    const st = lstatSync(`${root}/${p}`);
    const mode = (st.mode & 0o7777).toString(8);
    if (st.isSymbolicLink()) out.push(`l 777 ${p} ${readlinkSync(`${root}/${p}`)}`);
    else if (st.isDirectory()) { out.push(`d ${mode} ${p}`); walk(p); }
    else out.push(`f ${mode} ${p} ${createHash("sha256").update(readFileSync(`${root}/${p}`)).digest("hex")}`);
  }
};
walk("node_modules");
out.sort();
process.stdout.write(out.join("\n") + "\n");
