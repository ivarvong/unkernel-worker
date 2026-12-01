wasm: kwtel, payload heads of socket I/O and paths of slow file calls

Version 2 of struct kw_tel adds two host fields, set before boot like
the period:

- data_cap: after the SOCK record of a socket read or write that moved
  bytes, a DATA record with its first min(ret, data_cap) bytes (at most
  4096) as the user buffer holds them after the call: the buffer of
  read, write, recvfrom and sendto, or the iovecs of readv, writev,
  recvmsg and sendmsg in order (the first 8). The host tells HTTP
  requests and responses, FastCGI and MySQL commands apart with them.
- path_ns: after the SYS record of a file call (not on a socket) that
  took at least this long, a PATH record with the file's path: d_path
  of the fd, or the path argument of openat, newfstatat and statx.

Both are copied in task context before the record is reserved, so the
user copy may fault and sleep. Zero (the default) keeps the version 1
behaviour; nothing changes for user space either way.
