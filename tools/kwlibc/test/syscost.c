// syscost N: N getppid() calls and nothing else, to price one syscall from outside (run it with two values of N
// and divide the difference in wall time): the guest's own clock is not a stopwatch under workerd.
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) {
	long n = argc > 1 ? atol(argv[1]) : 0;
	volatile long s = 0;
	for (long i = 0; i < n; i++) s += getppid();
	return 0;
}
