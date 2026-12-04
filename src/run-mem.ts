// SPDX-License-Identifier: MIT
// A /run/'s guest RAM. With wasm-native processes (NATIVE_EXEC, native-wasi.ts) the heavy tools (git, python3,
// sqlite3) run in their own wasm memory, outside the guest, and the guest holds only init and /bin/sh: so such a run
// may ask for as little as NATIVE_MIN_MIB and leave the rest of the isolate to the tools. A run without them keeps
// the interpreted floor (an interpreted git or python needs the guest RAM itself).
// The floor is the kernel's, not the guest's: unkernel/js/core/kernel.ts refuses a boot that leaves less than 32 MiB
// above the kernel image (_end, about 11 MiB) and the initrd (1.8 MiB), so 16 and 24 MiB are refused ("need at least
// 46 MiB", measured in prod 2026-12-04) although a booted guest uses about 7.4 MiB (free -k at 46 MiB).

/** Least guest RAM of a /run/ on a Worker with wasm-native processes: the boot guard's 46 MiB, plus 2 MiB of slack. */
export const NATIVE_MIN_MIB = 48;
/** Least guest RAM of a /run/ without them. */
export const INTERP_MIN_MIB = 64;
/** Most guest RAM of a /run/. */
export const RUN_MAX_MIB = 128;

/** `asked` clamped to [native ? NATIVE_MIN_MIB : INTERP_MIN_MIB, RUN_MAX_MIB]; `dflt` when it is not a finite number. */
export function runMemoryMiB(asked: number, native: boolean, dflt: number): number {
	return Number.isFinite(asked) ? Math.min(RUN_MAX_MIB, Math.max(native ? NATIVE_MIN_MIB : INTERP_MIN_MIB, Math.round(asked))) : dflt;
}
