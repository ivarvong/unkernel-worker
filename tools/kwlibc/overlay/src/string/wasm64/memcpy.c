#include <string.h>
/* memory.copy (bulk memory). */
void *memcpy(void *restrict d, const void *restrict s, size_t n) { return __builtin_memcpy(d, s, n); }
