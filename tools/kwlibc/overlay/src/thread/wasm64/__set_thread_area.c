#include <stdint.h>
uintptr_t __kw_tp;
int __set_thread_area(void *p) { __kw_tp = (uintptr_t)p; return 0; }
