// POST /run/ for each (workload, swapDev) case; writes <OUT>/<case>.json and prints a summary line.
import { writeFileSync } from "node:fs";
const { BASE, TOK, OUT } = process.env;
const STAT = `awk '/^pswpin|^pswpout|^pgmajfault/ {printf "%s=%s ", $1, $2}' /proc/vmstat; awk '/^cpu / {printf "iowait_ticks=%s user=%s sys=%s", $6, $2, $4}' /proc/stat; echo`;
const W = {
	tmpfs: `sudo mkdir -p /mnt/h && sudo mount -t tmpfs -o size=256m tmpfs /mnt/h && sudo chmod 777 /mnt/h && ${STAT} && t0=$(date +%s%N) && head -c 100663296 /dev/urandom > /mnt/h/x && a=$(md5sum < /mnt/h/x) && b=$(md5sum < /mnt/h/x) && t1=$(date +%s%N) && echo "SUM $a $b same=$([ "$a" = "$b" ] && echo 1 || echo 0) work_ms=$(( (t1-t0)/1000000 ))" && ${STAT}`,
	awk: `${STAT} && t0=$(date +%s%N) && awk 'BEGIN{n=700000; for(i=0;i<n;i++) a[i]=sprintf("k%09d-payload-%d-abcdefghijklmnopqrstuvwxyz", i, i*7); s=0; for(r=0;r<2;r++) for(i=0;i<n;i++) s+=length(a[i]); print "AWK", s}' && t1=$(date +%s%N) && echo "work_ms=$(( (t1-t0)/1000000 ))" && ${STAT}`,
};
const cases = (process.argv.slice(2).length ? process.argv.slice(2) : ["tmpfs:file", "tmpfs:host", "awk:file", "awk:host"]);
for (const c of cases) {
	const [w, dev] = c.split(":");
	const t = Date.now();
	const r = await fetch(`${BASE}/run/bench-${w}-${dev}-${t}`, { method: "POST", headers: { authorization: `Bearer ${TOK}`, "content-type": "application/json" }, body: JSON.stringify({ cmds: [W[w], "free -m; cat /proc/swaps"], memoryMiB: 64, timeoutSec: 900, disk: { swapDev: dev, memoryMiB: 64 } }) });
	const txt = await r.text();
	writeFileSync(`${OUT}/${w}-${dev}.json`, txt);
	let j; try { j = JSON.parse(txt.trim()); } catch { console.log(c, r.status, txt.slice(0, 300)); continue; }
	const res = j.results ?? [];
	console.log(JSON.stringify({ case: c, wallMs: Date.now() - t, cmdMs: res[0]?.ms, code: res[0]?.code, out: String(res[0]?.out ?? "").slice(-700), swap: j.swap, hostSwap: j.hostSwap, rowsWritten: j.rowsWritten, sync: j.disk?.sync, syncMs: j.disk?.store?.syncMs, saves: j.disk?.store?.saves, err: j.error }));
}
