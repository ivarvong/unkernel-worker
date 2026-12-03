#include <string.h>
/* memory.fill (bulk memory). */
void *memset(void *d, int c, size_t n) { return __builtin_memset(d, c, n); }
