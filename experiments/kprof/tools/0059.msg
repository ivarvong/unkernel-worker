wasm: kwtel, forced telemetry for the host

Let the host record what the guest does, with no change to its programs
and nothing they can see or turn off: no file, no system call, no option.
The host asks for it before boot by setting KW_TEL_ON and a sample period
in the exported struct kw_tel; the kernel then allocates a 1 MiB ring at
boot and writes compact binary records into it from the arch's own hooks,
which the host drains as it drains kw_prof's rings:

- samples every kw_tel.period user instructions of a CPU, exactly (the
  budget is lowered to the end of the period, as prof.c does), with the
  user stack from kwemu's shadow call stack of the task: kwemu keeps one
  per task on BL, BLR and RET (kw_tel_enable(), kw_tel_stack(), outside
  its ABI), so stacks are exact without frame pointers or DWARF;
- per task: user instructions and system calls, in the switch records;
- __switch_to(); every exec (start_thread(), so kernel_execve() too) and
  the executable file mappings after it, mmap() and mprotect() with
  PROT_EXEC, clone and exit, for symbolization by path and inode;
- system calls with their duration; the socket behind accept, connect,
  read, write, close and shutdown on any family (AF_UNIX peers by their
  struct sock, AF_INET by port);
- page faults the mm counted (not the A/D fixups), major or minor, and
  the swap-ins, swap-outs, zswap loads and stores, major faults and
  direct reclaim each fault or system call caused;
- kwblk requests at issue and at completion.

Unarmed, each hook costs a load of kw_tel_armed. Armed, each user task
gets a 2 KiB shadow stack (freed in exit_thread(), hence
HAVE_EXIT_THREAD), copied at fork.
