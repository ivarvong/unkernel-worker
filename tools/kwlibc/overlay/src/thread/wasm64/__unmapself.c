#include <stddef.h>
#include "syscall.h"
_Noreturn void __unmapself(void *base, size_t size) { for (;;) __syscall(SYS_exit, 0); }
