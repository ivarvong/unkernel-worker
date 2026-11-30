const r=JSON.parse(require("fs").readFileSync(process.argv[2]));
console.log("error:", r.error||"", "elapsed", r.elapsedMs);
const g=r.results[1]?.out||""; const j=g.split("\n").reverse().find(l=>l.startsWith("{\"bench\""));
try{const o=JSON.parse(j); console.log("bench:", JSON.stringify(o.error?{error:o.error}:{rps:o.measured.rps,errors:o.measured.errors,codes:o.measured.codes,latencyMs:o.measured.latencyMs, byType:Object.fromEntries(Object.entries(o.measured.byType||{}).map(([k,v])=>[k,v.codes]))}))}catch(e){console.log("bench raw:", g.slice(-400))}
const d=r.results[2]?.out||""; console.log(d.slice(d.indexOf("== bench stderr"), d.indexOf("== mariadb.err")).slice(0,1500)); console.log(d.slice(d.indexOf("== dmesg"), d.indexOf("== fpm")));
const p=r.results[3]?.out||""; console.log(p.slice(0,3000).replace(/Database Error html \{[^]*?\} Error establishing/g,"Database Error [css] Error establishing"));
const f=r.faults; if(f){ console.log("faults:", JSON.stringify(f.stats)); for(const e of f.events) console.log(" ", JSON.stringify({icount:e.icount,taskInsns:e.taskInsns,comm:e.comm,tgid:e.tgid,conn:e.hit,syscall:e.syscall,ret:e.retName||e.ret,path:e.path,tWall:+(e.t/1000).toFixed(3)}));}
