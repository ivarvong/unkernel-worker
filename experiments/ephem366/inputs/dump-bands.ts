import { writeFileSync, mkdirSync } from "node:fs"
import { bundledGeoidBand } from "./ephem/packages/core/src/geoid-bundled.ts"
mkdirSync(process.argv[2], { recursive: true })
for (const b of process.argv.slice(3).map(Number)) writeFileSync(`${process.argv[2]}/${b}.bin`, bundledGeoidBand(b))
