/* The kernel has nowhere to build a signal frame in a wasm module: handlers are not run (yet), so nothing returns here. */
void __restore(void) { __builtin_trap(); }
void __restore_rt(void) { __builtin_trap(); }
