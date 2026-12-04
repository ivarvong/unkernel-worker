/**
 * The platform resetting a VM's Durable Object under a run. Its storage is gone for this instance: a save that
 * fails so must not be turned into EIO for the guest; the run is stopped and replayed on a fresh instance
 * (index.ts runVm, up to RUN_REPLAYS; the replay rolls the disk back to where the dead run started).
 * - "Durable Object reset because its code was updated": brand-new objects in their first minute, and deploys.
 * - "Durable Object storage operation exceeded timeout which caused object to be reset".
 * - "Durable Object's isolate exceeded its memory limit and was reset.": the shared isolate (many co-located VM
 *   objects) went over its limit. Every later storage write of this instance fails with it; before it was listed
 *   here a CI shard's /data saves failed three times and the shard ended "disk not synced: saveErrors=3".
 * - A lost connection to the object, or an overloaded object.
 */
export const STORAGE_RESET = /code was updated|object to be reset|isolate exceeded its memory limit and was reset|Network connection lost|Durable Object is overloaded/;

/** True when `e` (an Error or a message) is the platform's reset of the object, not the guest's or the run's failure. */
export const isPlatformReset = (e: unknown): boolean => STORAGE_RESET.test(e instanceof Error ? e.message : String(e));
