const [b64,out,m1,m2,m3]=process.argv.slice(2);
const marks=["M1","M2","M3"].map((m)=>({name:"marker-"+m,syscall:"openat",path:"/data/kf/"+m,delayMs:0}));
const rules=[...marks];
if (m1) rules.push(
  {name:"a.bin-eio-once",blk:{dev:1,op:"read",sectors:[4460544,4462592]},errno:"EIO",nth:1,times:1,afterInsns:+m1},
  {name:"a.bin-eio-always",blk:{dev:1,op:"read",sectors:[4460544,4462592]},errno:"EIO",afterInsns:+m2},
  {name:"wdb-reads-eio",blk:{dev:1,op:"read"},errno:"EIO",afterInsns:+m3});
const b={memoryMiB:128,timeoutSec:600,swap:0,outMax:16000,deterministic:{seed:1},faults:{rules},
 cmds:["sudo sh -c 'mkdir -p /data/kf && dd if=/dev/urandom of=/data/kf/a.bin bs=64k count=16 2>/dev/null && rm -rf /data/kf/etcs && cp -r /etc /data/kf/etcs && md5sum /data/kf/a.bin > /data/kf/a.md5 && sync && dmesg -c >/dev/null; grep \" /data \" /proc/mounts'",
  "echo "+b64+" | base64 -d > /tmp/c.sh; sudo sh /tmp/c.sh 2>&1"]};
require("fs").writeFileSync(out,JSON.stringify(b));
