/* main(int, char **, char **) for crt1 (crt/wasm64/crt1.c): linked only into a program without a __main_argc_argv of its own. */
extern char **__environ;
int __kw_main3(int, char **, char **) __asm__("main");
int __main_argc_argv(int argc, char **argv) { return __kw_main3(argc, argv, __environ); }
