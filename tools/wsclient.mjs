// SPDX-License-Identifier: MIT
// usage: node wsclient.mjs "<ws-url>/vm/<id>?t=<VM_TOKEN>" <seconds> [cmd...]
const [url, secs, ...cmds] = process.argv.slice(2);
const ws = new WebSocket(url); ws.binaryType = "arraybuffer";
const dec = new TextDecoder(); let out = ""; const t0 = Date.now();
ws.onopen = () => console.log(`[open ${Date.now() - t0}ms]`);
ws.onmessage = (e) => { if (typeof e.data !== "string") { const s = dec.decode(e.data, { stream: true }); out += s; process.stdout.write(s); } };
ws.onclose = (e) => { console.log(`\n[close ${e.code} ${e.reason} ${Date.now() - t0}ms]`); process.exit(0); };
ws.onerror = (e) => console.log("[error]", e.message);
let i = 0, sent = 0;
setInterval(() => {
  // oxlint-disable-next-line no-control-regex -- strips ANSI escape sequences (ESC is the point)
  if (i < cmds.length && /[#$⇒] $/.test(out.slice(sent).replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, ""))) { sent = out.length; console.log(`\n[prompt ${Date.now() - t0}ms]`); ws.send(new TextEncoder().encode(cmds[i++] + "\n")); }
}, 200);
setTimeout(() => { console.log(`\n[done ${Date.now() - t0}ms]`); process.exit(0); }, Number(secs) * 1000);
