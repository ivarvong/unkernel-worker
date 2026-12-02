// SPDX-License-Identifier: MIT
// Guest swap, on by default at every boot (/run/, the job API, CI shards, the /vm/ terminal): a swapfile on the
// persistent data disk, fallocate'd (no rows are written until a slot is used), with zswap (lz4, 10% of RAM) in
// front. Swap I/O is ordinary data-disk blocks, so a job's checkpoint seals it with the disk and a restored kernel
// already has it on (the script is not run again there; it is idempotent anyway).

export const SWAP_FILE = "/data/swapfile";
/** Default swapfile size (MiB); the SWAP_MIB var overrides it, 0 turns the default off. */
export const SWAP_DEFAULT_MIB = 1024;
/** Default zswap pool (% of guest RAM); store.ts DISK_DEFAULTS.zswapPct is this, so a boot with or without a request's `disk` config gets the same pool. */
export const ZSWAP_DEFAULT_PCT = 10;

/** The swap size for a request: `asked` (MiB; 0 = none) if given, else SWAP_MIB, else the default. */
export function swapMiB(asked: unknown, env: unknown): number {
	const pick = (v: unknown) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v)) ? Math.max(0, Math.min(8192, Math.round(Number(v)))) : undefined;
	return pick(asked) ?? pick((env as { SWAP_MIB?: unknown } | undefined)?.SWAP_MIB) ?? SWAP_DEFAULT_MIB;
}

/**
 * Root shell that makes SWAP_FILE at least `mib` MiB and active, and zswap on. Idempotent: an active swapfile of
 * that size or more is left alone; a smaller one is replaced (a CI job asking for more than the default). Quiet
 * on success; exits 0 without /data (distro "none").
 */
export function swapScript(mib: number): string {
	const f = SWAP_FILE, want = mib * 1024 * 1024;
	return [
		"grep -q ' /data ' /proc/mounts || exit 0",
		`if [ "$(stat -c %s ${f} 2>/dev/null || echo 0)" -lt ${want} ]; then`,
		`  if grep -q '^${f} ' /proc/swaps; then swapoff ${f} || exit 1; fi`,
		`  rm -f ${f} && fallocate -l ${mib}M ${f} && chmod 600 ${f} && mkswap ${f} >/dev/null || exit 1`,
		"fi",
		`grep -q '^${f} ' /proc/swaps || swapon ${f} || exit 1`,
		`z=/sys/module/zswap/parameters; if [ -d $z ]; then echo lz4 > $z/compressor 2>/dev/null; echo ${ZSWAP_DEFAULT_PCT} > $z/max_pool_percent; echo N > $z/shrinker_enabled 2>/dev/null; echo 1 > $z/enabled; fi`,
		// Reclaim for a slow swap device (prod: swap-out is a Durable Object SQLite commit, ms each, behind the host's
		// dirty gate): start kswapd earlier and keep a reserve, so allocations made while pages are in writeback
		// (zswap's own writeback worker among them) do not find RAM empty and OOM-kill. With the defaults a 48 MiB
		// guest with swap on was OOM-killed under a 96 MB hog (min_free 758 KiB, watermark_scale_factor 10).
		"mt=$(awk '/^MemTotal/ {print $2}' /proc/meminfo); mf=$((mt / 12)); [ $mf -lt 4096 ] && mf=4096; [ $mf -gt 8192 ] && mf=8192",
		"echo $mf > /proc/sys/vm/min_free_kbytes; echo 200 > /proc/sys/vm/watermark_scale_factor; echo 100 > /proc/sys/vm/swappiness",
	].join("\n");
}

/**
 * Root shell for the host swap device (hostswap.ts): find the kwblk disk of exactly `mib` MiB, mkswap it and turn
 * it on with discard; zswap off (the host compresses). The same reclaim knobs as swapScript.
 */
export function hostSwapScript(mib: number): string {
	return [
		`dev=; for b in /sys/block/wd*; do [ "$(cat $b/size)" = "${mib * 2048}" ] && dev=/dev/\${b##*/}; done; [ -n "$dev" ] || { echo "no ${mib} MiB host swap disk"; exit 1; }`,
		"grep -q \"^$dev \" /proc/swaps || { mkswap $dev >/dev/null && swapon -d $dev; } || exit 1",
		"z=/sys/module/zswap/parameters; [ -d $z ] && echo 0 > $z/enabled",
		...swapScript(mib).split("\n").slice(-2),
	].join("\n");
}

/** Run hostSwapScript in a booted kernel, as root. */
export async function enableHostSwap(vm: Parameters<typeof enableSwap>[0], mib: number): Promise<{ mib: number; ok: boolean; ms: number; out?: string }> {
	const t = Date.now();
	const r = await vm.exec("/bin/sh", ["-c", `if command -v sudo >/dev/null; then exec sudo sh -c "$0"; else exec sh -c "$0"; fi`, hostSwapScript(mib)]);
	const out = (r.stdout + r.stderr).trim();
	return { mib, ok: r.exitCode === 0, ms: Date.now() - t, ...(out ? { out: out.slice(-300) } : {}) };
}

/** A shell line that runs swapScript as root (for scripts that run as the guest user). */
export function swapLine(mib: number): string {
	return `sudo sh -c ${shq(swapScript(mib))}`;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Run swapScript in a booted kernel, as root. */
export async function enableSwap(vm: { exec(file: string, args: readonly string[], opts?: object): Promise<{ exitCode: number | null; stdout: string; stderr: string }> }, mib: number): Promise<{ mib: number; ok: boolean; ms: number; out?: string }> {
	if (mib <= 0) return { mib: 0, ok: true, ms: 0 };
	const t = Date.now();
	const r = await vm.exec("/bin/sh", ["-c", `if command -v sudo >/dev/null; then exec sudo sh -c "$0"; else exec sh -c "$0"; fi`, swapScript(mib)]);
	const out = (r.stdout + r.stderr).trim();
	return { mib, ok: r.exitCode === 0, ms: Date.now() - t, ...(out ? { out: out.slice(-300) } : {}) };
}
