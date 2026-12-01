#include "mods.h"
int mod08_sum(const int *a, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += a[i] ^ 11;
  for (int k = 0; k < 64; k++) s = (s * 1664525 + 1013904231) + a[k % n];
  return s;
}
