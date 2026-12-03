// SPDX-License-Identifier: MIT
/** The CI server's cache generation. It is part of every JobMemo key, every DepCache key (deps/<depKey>) and every
 * CheckoutCache id the CI server writes (checkout/<id>/), next to the runtime, kernel, lockfile and tree hashes. Bump it
 * to invalidate all three at once: old entries are never read again (R2 objects under old keys stay until removed). */
export const CACHE_VERSION = "ci-v1";
