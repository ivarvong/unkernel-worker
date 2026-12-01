// Parse a /run result's entry.kwemu (words = 11 counters + 192 op_hist).
const H = ["nop","movi","movk","mov","add_i","adds_i","logic_i","ands_i","addsub_r","addsubs_r","add_rr","adds_rr","logic_r","ands_r","logic_ror","ubfm","sbfm","bfm","extr","lslv","lsrv","asrv","rorv","csel","ccmp","madd","maddl","umulh","smulh","udiv","sdiv","rev1","adc","ldr8_i","ldr16_i","ldr32_i","ldr64_i","ldr8_w","ldr16_w","ldr32_w","ldr64_w","ldr8_r","ldr16_r","ldr32_r","ldr64_r","str8_i","str16_i","str32_i","str64_i","str8_w","str16_w","str32_w","str64_w","str8_r","str16_r","str32_r","str64_r","ldp32","ldp64","ldp32_w","ldp64_w","stp32","stp64","stp32_w","stp64_w","ldr_v","ldr_q_i","ldr_q_w","ldr_q_r","str_q_i","str_q_w","str_q_r","ldp_q","ldp_q_w","stp_q","stp_q_w","bcond_x","cbz_x","tbz_x","b_f","bl_f","bcond","cbz","tbz","b","bl","br","blr","goto","generic"];
const CORE = ["lookups_slow","revalidated","decoded","resets","blocks","block_insns","single_steps","walks_r","walks_w","walks_x","generic_ops"];

export function parseKwemu(k) {
  if (!k?.words) return null;
  const w = k.words;
  const core = Object.fromEntries(CORE.map((n, i) => [n, w[i] ?? 0]));
  const hist = [];
  let histSum = 0;
  for (let i = 0; i < H.length; i++) {
    const n = w[11 + i] ?? 0;
    if (n) { hist.push({ kind: H[i], n, i }); histSum += n; }
  }
  hist.sort((a, b) => b.n - a.n);
  const loads = hist.filter(h => h.kind.startsWith("ldr") || h.kind.startsWith("ldp")).reduce((s, h) => s + h.n, 0);
  const stores = hist.filter(h => h.kind.startsWith("str") || h.kind.startsWith("stp")).reduce((s, h) => s + h.n, 0);
  const flagAlu = hist.filter(h => /adds|ands|ccmp|adc/.test(h.kind)).reduce((s, h) => s + h.n, 0);
  const branches = hist.filter(h => /^(b|bl|br|blr|bcond|cbz|tbz|b_f|bl_f|goto)/.test(h.kind)).reduce((s, h) => s + h.n, 0);
  const mem = loads + stores;
  const ic = k.icount || histSum || 1;
  return {
    icount: k.icount,
    histSum,
    core,
    insnsPerBlock: core.block_insns / Math.max(core.blocks, 1),
    decodeShare: core.decoded / ic,
    genericShare: (core.generic_ops || hist.find(h => h.kind === "generic")?.n || 0) / ic,
    slowLookupShare: core.lookups_slow / ic,
    walks: core.walks_r + core.walks_w + core.walks_x,
    classShare: {
      load: loads / ic, store: stores / ic, mem: mem / ic,
      flagAlu: flagAlu / ic, branch: branches / ic,
      generic: (hist.find(h => h.kind === "generic")?.n || 0) / ic,
    },
    top: hist.slice(0, 25).map(h => ({ kind: h.kind, n: h.n, pct: +(100 * h.n / ic).toFixed(3) })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import("node:fs");
  const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const entries = j.results ?? j.benches ?? [j];
  for (const e of Array.isArray(entries) ? entries : [entries]) {
    const k = e.kwemu ?? e;
    if (!k?.words) continue;
    console.log("==", (e.cmd ?? e.name ?? "?").slice(0, 80));
    console.log(JSON.stringify(parseKwemu(k), null, 2));
  }
}
