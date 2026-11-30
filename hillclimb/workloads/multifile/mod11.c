#include "mods.h"
int mod11_sum(const int *a, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += a[i] ^ 14;
  for (int k = 0; k < 64; k++) s = (s * 1664525 + 1013904234) + a[k % n];
  return s;
}
