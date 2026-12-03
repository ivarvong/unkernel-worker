// ephem's 366-day /v1/crossing computation (core crossingRequest, the code the Api runs), reading DE440 blocks from ./blocks.
import { readFileSync } from "node:fs"
import { crossingRequest } from "./ephem/packages/core/src/sky.ts"
import { setGeoidSource } from "./ephem/packages/core/src/geoid.ts"
const bundledGeoidBand = (b: number) => { return new Uint8Array(readFileSync(`geoid/${b}.bin`)) }
let bands = 0; setGeoidSource((b) => { bands++; process.stderr.write(`geoid band ${b}\n`); return bundledGeoidBand(b) })
const dir = process.argv[2] ?? "blocks"
let reads = 0
const cache = new Map<number, ArrayBuffer>()
const src = (i: number) => {
  reads++
  let b = cache.get(i)
  if (!b) { const x = readFileSync(`${dir}/${i}.bin`); b = x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength) as ArrayBuffer; cache.set(i, b) }
  return b
}
const S = Date.parse("2026-11-21T00:00:00Z"), DAY = 86_400_000
const q = { lat: 40.7, lon: -74, body: "moon" as const, altitude: 0, altitudeType: "apparent" as const, aim: "upper" as const }
const which = (process.argv[3] ?? "30,366").split(",").map(Number)
for (const days of which) {
  const t0 = performance.now(), c0 = process.cpuUsage()
  const r = crossingRequest(src, { ...q, startMs: S, endMs: S + days * DAY })
  const c = process.cpuUsage(c0), t = performance.now() - t0
  const n = "ok" in r ? r.ok.crossings.length : -1
  console.log(JSON.stringify({ days, crossings: n, wallMs: +t.toFixed(1), cpuUserMs: +(c.user / 1000).toFixed(1), cpuSysMs: +(c.system / 1000).toFixed(1), blockReads: reads }))
}
