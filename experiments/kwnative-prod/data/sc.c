#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>
int main(int c, char **v) { long n = atol(v[1]); struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a);
 for (long i = 0; i < n; i++) getppid(); clock_gettime(CLOCK_MONOTONIC, &b);
 printf("%.4f\n", ((b.tv_sec - a.tv_sec) * 1e9 + (b.tv_nsec - a.tv_nsec)) / 1e3 / n); return 0; }
