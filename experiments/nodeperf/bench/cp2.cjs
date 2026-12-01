const cp = require("child_process");
console.log("start");
const c = cp.spawn("/bin/sh", ["-c", "echo line1; echo line2"]);
c.stdout.on("data", (d) => console.log("data:", JSON.stringify(String(d))));
c.on("close", (code) => console.log("close", code));
