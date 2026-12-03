/* The thread pointer is a variable (src/thread/wasm64/__set_thread_area.c): one thread. */
extern uintptr_t __kw_tp;
static inline uintptr_t __get_tp()
{
	return __kw_tp;
}

#define MC_PC pc
