wasm: kfault, fault injection for the host

Let the host inject faults the guest cannot see coming or turn off: no
file, no system call, no option. The host writes rules into the exported
struct kw_fault (before boot, or while the kernel is suspended between
runs, which on UP is whenever host code runs) and sets kw_fault.armed.

A rule is a match, an action and a trigger:

- match: a system call (a bitmap of arm64 numbers), a kwblk request or a
  network frame (kwnet transmit and receive, loopback); optionally the
  task's comm (exact or prefix) and tgid, a path prefix (the file behind
  the fd, the path argument of the *at() calls made absolute, an AF_UNIX
  socket's address or its peer's), the kind of fd, a TCP or UDP port, a
  request id (kw_fault_req_of(), weak), a block device and sector range;
- action: fail with an errno without making the call (or the request),
  sleep N ms of guest time first, cap a read's or write's count, lose a
  frame (or a write), flip a byte of what a read returned (only with
  KW_FAULT_F_CORRUPT), step CLOCK_REALTIME, or kill the task's process
  as the OOM killer does, with its message and oom_kill counted;
- trigger: from the Nth unit for a number of injections, with a
  probability decided by a hash of (seed, rule, unit ordinal), and only
  once the CPU's user instruction count passes a value; a unit is a
  call, a socket (sock_gen_cookie(): each socket's first match decides
  for all of its matches) or a request id.

Triggers depend only on what the guest did, so the same rules on the same
instruction stream inject at the same points. Every injection is logged
as a KW_TEL_KFAULT record (the CPU's and the task's user instruction
counts, the task, the call and its arguments, the path, the action and
what the caller got) into a 64 KiB ring the host drains, and into kwtel's
ring when telemetry is armed (kw_tel_put()). While armed, each task's
user instructions are counted around kw_run().

Unarmed, each hook costs a load of kw_fault.armed and a branch: in
do_syscall(), around kw_run() in user_mode_loop(), in kwblk_queue_rq(),
in kwnet's transmit and receive paths and in loopback_xmit().
