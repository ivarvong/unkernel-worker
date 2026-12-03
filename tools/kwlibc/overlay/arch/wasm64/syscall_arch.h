#define __SYSCALL_LL_E(x) (x)
#define __SYSCALL_LL_O(x) (x)

/*
 * Every syscall is one call: __kw_sys() (src/internal/wasm64/kwsys.c) answers
 * the memory calls itself and passes the rest to the import "kw" "syscall",
 * which the host runs through the kernel's arm64 table. Numbers and
 * structures are aarch64's (bits/), pointers are addresses in this module's
 * memory, which the kernel reads and writes through the host.
 */
long __kw_sys(long, long, long, long, long, long, long);

static inline long __syscall0(long n) { return __kw_sys(n, 0, 0, 0, 0, 0, 0); }
static inline long __syscall1(long n, long a) { return __kw_sys(n, a, 0, 0, 0, 0, 0); }
static inline long __syscall2(long n, long a, long b) { return __kw_sys(n, a, b, 0, 0, 0, 0); }
static inline long __syscall3(long n, long a, long b, long c) { return __kw_sys(n, a, b, c, 0, 0, 0); }
static inline long __syscall4(long n, long a, long b, long c, long d) { return __kw_sys(n, a, b, c, d, 0, 0); }
static inline long __syscall5(long n, long a, long b, long c, long d, long e) { return __kw_sys(n, a, b, c, d, e, 0); }
static inline long __syscall6(long n, long a, long b, long c, long d, long e, long f) { return __kw_sys(n, a, b, c, d, e, f); }

#define IPC_64 0
