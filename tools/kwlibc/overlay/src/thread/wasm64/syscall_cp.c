#include "syscall.h"
/* No cancellation (no threads): the cancellation point is the syscall. */
hidden const char __cp_begin[1], __cp_end[1], __cp_cancel[1];
hidden long __syscall_cp_asm(volatile int *cancel, syscall_arg_t nr, syscall_arg_t u, syscall_arg_t v, syscall_arg_t w, syscall_arg_t x, syscall_arg_t y, syscall_arg_t z)
{
	return __syscall(nr, u, v, w, x, y, z);
}
