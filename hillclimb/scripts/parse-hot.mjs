// Coverage of executed insns by unique code pages / blocks from a /run entry.hot dump.
export function parseHot(hot) {
  if (!hot) return null;
  const blks = (hot.blks ?? []).map((r) => ({
    host_page: r[0],
    pc: r[1],
    hash: r[2],
    insns: r[3],
    entries: r[4],
    ninsn: r[5],
    off: r[1] & 0xfff,
  })).sort((a, b) => b.insns - a.insns);
  const pages = (hot.pages ?? []).map((r) => ({
    host_page: r[0],
    phys: r[1],
    hash: r[2],
    insns: r[3],
    entries: r[4],
  })).sort((a, b) => b.insns - a.insns);
  const totalBlks = blks.reduce((s, b) => s + b.insns, 0);
  const totalPages = pages.reduce((s, p) => s + p.insns, 0);
  const total = totalPages || totalBlks;
  const overflow = (hot.overflow_insns ?? 0) + (hot.overflow_pages ?? 0);
  function cover(list, fracs, field = "insns") {
    const out = {};
    let acc = 0, i = 0;
    for (const f of fracs) {
      const want = f * total;
      while (i < list.length && acc < want) {
        acc += list[i][field];
        i += 1;
      }
      out[f] = { n: i, insns: acc, pct: total ? +(100 * acc / (total + overflow)).toFixed(3) : 0, bytes: i * 4096 };
    }
    return out;
  }
  return {
    nblk: hot.nblk,
    npage: hot.npage,
    overflow_insns: hot.overflow_insns,
    overflow_entries: hot.overflow_entries,
    overflow_pages: hot.overflow_pages,
    accounted_insns: total,
    unique_blocks: blks.length,
    unique_pages: pages.length,
    page_cover: cover(pages, [0.8, 0.9, 0.99, 1.0]),
    block_cover: cover(blks, [0.8, 0.9, 0.99, 1.0]),
    top_pages: pages.slice(0, 20),
    top_blocks: blks.slice(0, 25),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import("node:fs");
  const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const entries = j.results ?? [j];
  for (const e of Array.isArray(entries) ? entries : [entries]) {
    if (!e.hot) continue;
    console.log("==", String(e.cmd ?? e.name ?? "?").slice(0, 80), "ms", e.ms, "icount", e.kwemu?.icount ?? e.insns);
    console.log(JSON.stringify(parseHot(e.hot), null, 2));
  }
}
