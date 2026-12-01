#include <stdio.h>
#include "mods.h"
#define N 4096
int main(void) {
  int a[N], t = 0;
  for (int i = 0; i < N; i++) a[i] = i * 3 + 1;
  t += mod00_sum(a, N);
  t += mod01_sum(a, N);
  t += mod02_sum(a, N);
  t += mod03_sum(a, N);
  t += mod04_sum(a, N);
  t += mod05_sum(a, N);
  t += mod06_sum(a, N);
  t += mod07_sum(a, N);
  t += mod08_sum(a, N);
  t += mod09_sum(a, N);
  t += mod10_sum(a, N);
  t += mod11_sum(a, N);
  printf("%d\n", t);
  return 0;
}
