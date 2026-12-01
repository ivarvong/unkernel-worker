#include "mods.h"
int mod00_sum(const int *a, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += a[i] ^ 3;
  for (int k = 0; k < 64; k++) s = (s * 1664525 + 1013904223) + a[k % n];
  return s;
}
