#include <features.h>
#include "libc.h"

/*
 * The host calls the export _start_c(p), p at argc, argv, envp, auxv in the
 * module's memory: it puts them at __heap_base (an export) and names the
 * first address after them in the auxv entry AT_KW_BRK, where the break
 * starts (src/internal/wasm64/kwsys.c).
 *
 * clang gives main three names by its parameters: main(void) is
 * __main_void, main(int, char **) is __main_argc_argv, and a main with envp
 * stays main. The first two are referenced here; for the third, libc.a's
 * src/env/wasm64/kwmain3.c defines __main_argc_argv around it and is only
 * linked when the program has none (kwcc drops the linker's warning about
 * main's signature that this causes for a main(void) program).
 */
weak int __main_void(void);
int __main_argc_argv(int, char **);
weak void _init();
weak void _fini();
int __libc_start_main(int (*)(), int, char **,
	void (*)(), void(*)(), void(*)());

static int kw_main(int argc, char **argv, char **envp)
{
	return __main_void ? __main_void() : __main_argc_argv(argc, argv);
}

long *__kw_argp;

void _start_c(long *p)
{
	int argc = p[0];
	__kw_argp = p;
	char **argv = (void *)(p+1);
	__libc_start_main(kw_main, argc, argv, _init, _fini, 0);
}
