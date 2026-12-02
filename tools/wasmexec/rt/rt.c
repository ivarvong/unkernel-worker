// SPDX-License-Identifier: MIT
// rt: what one call out of a wasm program costs under kwrun, layer by layer (kwhost.ping in src/wasmexec.ts), and
// whether the Loader isolate can compile a module at run time.
//   clang --target=wasm32-wasip1 -O2 rt.c -o rt.wasm ; kwrun rt.wasm [N]
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <sys/stat.h>
__attribute__((import_module("kwhost"), import_name("ping0"))) int ping0(void);
__attribute__((import_module("kwhost"), import_name("ping"))) int ping(int kind);
__attribute__((import_module("kwhost"), import_name("compiles"))) int compiles(const unsigned char *p, unsigned n);
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e6 + t.tv_nsec / 1e3; }
int main(int argc, char **argv) {
	int n = argc > 1 ? atoi(argv[1]) : 2000;
	static const char *name[] = { "wasm -> JS import, sync", "+ JSPI suspend/resume, same isolate", "+ RPC to the Worker's isolate", "+ vsock, kwrun, one fstat in the guest" };
	double t = now(); volatile int s = 0;
	for (int i = 0; i < n * 100; i++) s += ping0();
	printf("%-44s %9.3f us\n", name[0], (now() - t) / (n * 100.0));
	for (int k = 1; k <= 3; k++) { t = now(); for (int i = 0; i < n; i++) s += ping(k); printf("%-44s %9.3f us\n", name[k], (now() - t) / n); }
	static const unsigned char empty[8] = { 0, 'a', 's', 'm', 1, 0, 0, 0 };
	printf("run-time WebAssembly.Module in this isolate: %s\n", compiles(empty, 8) ? "yes" : "no");
	return 0;
}
