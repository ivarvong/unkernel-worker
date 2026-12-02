#include <errno.h>
/* No threads and no fork: a wasm stack cannot be copied or shared. */
int __clone(int (*fn)(void *), void *stack, int flags, void *arg, ...) { return -ENOSYS; }
