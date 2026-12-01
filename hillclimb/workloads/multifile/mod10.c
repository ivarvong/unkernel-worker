#include "mods.h"
int mod10_sum(const int *a, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += a[i] ^ 13;
  for (int k = 0; k < 64; k++) s = (s * 1664525 + 1013904233) + a[k % n];
  return s;
}
