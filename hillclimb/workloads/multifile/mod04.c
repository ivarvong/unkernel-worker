#include "mods.h"
int mod04_sum(const int *a, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += a[i] ^ 7;
  for (int k = 0; k < 64; k++) s = (s * 1664525 + 1013904227) + a[k % n];
  return s;
}
