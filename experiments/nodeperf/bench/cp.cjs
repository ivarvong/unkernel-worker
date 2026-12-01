const cp = require("child_process"), fs = require("fs");
console.log("sync:", cp.execSync("echo hi from sh; uname -m").toString().trim().replace(/\n/g, " "));
fs.writeFileSync("/tmp/cp-a.txt", "written before the child\n");
console.log("child sees:", cp.execSync("cat /tmp/cp-a.txt", { encoding: "utf8" }).trim());
cp.execSync("echo from-child > /tmp/cp-b.txt");
console.log("we see the child's file:", fs.readFileSync("/tmp/cp-b.txt", "utf8").trim());
const r = cp.spawnSync(process.execPath, ["-e", "console.log(6*7, process.argv.length)"], { encoding: "utf8" });
console.log("node child:", r.status, r.stdout.trim());
try { cp.execSync("exit 3", { stdio: "pipe" }); } catch (e) { console.log("exit 3 ->", e.status); }
const c = cp.spawn("sh", ["-c", "for i in 1 2 3; do echo line $i; done; echo err >&2; exit 5"]);
let got = "";
c.stdout.on("data", (d) => (got += d));
c.stderr.on("data", (d) => (got += "[2]" + d));
c.on("close", (code) => {
  console.log("async:", JSON.stringify(got), "code", code);
  cp.exec("echo $((6*7))", (err, so) => console.log("exec:", err, so.trim()));
  const cat = cp.spawn("cat"); let back = ""; cat.stdout.on("data", (d) => (back += d)); cat.on("close", () => console.log("stdin round trip:", back)); cat.stdin.write("ping "); cat.stdin.end("pong");
});
