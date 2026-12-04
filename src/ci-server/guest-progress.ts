/** One step's result in a guest /job's output: its rc and its log segment (the "UKTASK <tag> RC=<rc>" line and its tail). */
export type GuestStep = { readonly rc: number; readonly out: string };
/** What a guest job's output shows so far: setup-ok, and each step's result once complete (else null). */
export type GuestProgress = { readonly setupOk: boolean; readonly steps: readonly (GuestStep | null)[] };

/** Read a guest job's output tail, while the job runs (`ended` false) or after it (`ended` true). The output starts with the
 * script's own text, which contains every "UKTASK <tag> RC=$rc" and "echo setup-ok": only real result lines count (digits
 * after "RC=", at a line start; "setup-ok" alone on a line). A step's segment runs from its result line to the next one; while
 * the job runs, a step is complete only once a later result line follows it (until then its log tail may still be printing).
 * Fail closed: no step counts before setup-ok. */
export function guestProgress(out: string, tags: readonly string[], ended: boolean): GuestProgress {
	const setupOk = /(^|\n)setup-ok\n/.test(out);
	const steps = tags.map((tag): GuestStep | null => {
		if (!setupOk) return null;
		const marker = `\nUKTASK ${tag} RC=`;
		const at = lastResult(out, marker);
		const next = at < 0 ? -1 : out.indexOf("\nUKTASK ", at);
		const m = at < 0 || (next < 0 && !ended) ? null : /^UKTASK \S+ RC=(\d+)/.exec(out.slice(at, next < 0 ? undefined : next));
		return m === null ? null : { rc: Number(m[1]), out: out.slice(at, next < 0 ? undefined : next) };
	});
	return { setupOk, steps };
}

/** The index just after the newline of the last real result line for `marker` ("\nUKTASK <tag> RC=" then a digit), or -1. */
const lastResult = (out: string, marker: string): number => {
	for (let k = out.lastIndexOf(marker); k >= 0; k = k === 0 ? -1 : out.lastIndexOf(marker, k - 1)) if (/^\d/.test(out.slice(k + marker.length))) return k + 1;
	return -1;
};
