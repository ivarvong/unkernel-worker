import { createReadStream, writeFileSync } from "node:fs";
import { createGunzip } from "node:zlib";

const TEL = { 0:"PAD",1:"SAMPLE",2:"SWITCH",3:"EXEC",4:"MMAP",5:"SYS",6:"FAULT",7:"VM",8:"SOCK",9:"BLK",10:"CLONE",11:"EXIT",12:"COUNTERS",13:"BOOT",100:"STACK",101:"SAMPLE_REF" };
const SYS = {
  17:"getcwd",21:"epoll_ctl",22:"epoll_pwait",25:"fcntl",29:"ioctl",48:"faccessat",49:"chdir",
  56:"openat",57:"close",61:"waitid",62:"lseek",63:"read",64:"write",65:"readv",66:"writev",
  67:"pread64",68:"pwrite64",69:"preadv",70:"pwritev",71:"sendfile",73:"getdents64",79:"newfstatat",
  80:"fstat",82:"fsync",83:"fdatasync",96:"set_tid_address",98:"futex",103:"statfs",
  134:"rt_sigprocmask",135:"rt_sigtimedwait",167:"prctl",172:"gettid?",178:"gettid",
  198:"socket",202:"accept",203:"connect",204:"listen",205:"getsockname",206:"sendto",207:"recvfrom",
  208:"setsockopt",209:"getsockopt",210:"shutdown",211:"sendmsg",212:"recvmsg",215:"clock_gettime",
  220:"clone",222:"mmap",226:"mprotect",227:"munmap",233:"madvise",242:"accept4",278:"getrandom",
  269:"sendmmsg",286:"preadv2",287:"pwritev2",437:"openat2",
};

const types = Object.create(null);
const sys = Object.create(null);
let sysN = 0, sysDur = 0, faults = 0, faultDur = 0, records = 0, bad = 0;
let firstTs = null, lastTs = 0;
let pending = Buffer.alloc(0);

function consume(buf) {
  let p = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (p + 16 <= buf.length) {
    const type = dv.getUint16(p, true);
    const len = dv.getUint16(p + 2, true);
    if (len < 16) { bad++; p += 16; continue; }
    if (p + len > buf.length) break;
    const ts = Number(dv.getBigUint64(p + 8, true));
    if (firstTs == null) firstTs = ts;
    lastTs = ts;
    const name = TEL[type] ?? `type_${type}`;
    types[name] = (types[name] || 0) + 1;
    records++;
    const b = p + 16;
    if (type === 5 && b + 24 <= p + len) {
      const nr = dv.getUint32(b, true);
      const dur = Number(dv.getBigUint64(b + 16, true));
      const nm = SYS[nr] ?? `sys_${nr}`;
      sys[nm] = sys[nm] || { n: 0, dur: 0 };
      sys[nm].n++; sys[nm].dur += dur;
      sysN++; sysDur += dur;
    } else if (type === 6 && b + 16 <= p + len) {
      const dur = Number(dv.getBigUint64(b + 8, true));
      faults++; faultDur += dur;
    }
    p += len;
  }
  return p;
}

const src = "/workspace/unkernel-wp/out/repack/kprof/repack-h0.kwtel.gz";
const gunzip = createGunzip();
createReadStream(src).pipe(gunzip);
for await (const chunk of gunzip) {
  const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  const used = consume(buf);
  pending = buf.subarray(used);
}
const spanNs = firstTs == null ? 0 : lastTs - firstTs;
const rank = (obj) => Object.entries(obj).sort((a, b) => b[1].n - a[1].n);
const out = {
  records, bad, leftover: pending.length,
  span_s: +(spanNs / 1e9).toFixed(3),
  types,
  syscalls: {
    count: sysN,
    dur_s: +(sysDur / 1e9).toFixed(3),
    top: rank(sys).slice(0, 25).map(([n, v]) => ({ name: n, n: v.n, dur_s: +(v.dur / 1e9).toFixed(3) })),
  },
  faults: { count: faults, dur_s: +(faultDur / 1e9).toFixed(3) },
};
writeFileSync("/workspace/unkernel-wp/out/repack/kprof/repack-h0-kwtel-counts.json", JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));
