// SPDX-License-Identifier: MIT
// Entry point of the `unkernel-ci` Worker (ci-worker/cloudflare.config.ts): the CI orchestrator, with the CI
// platform (src/platform: config, triggers, registry, UI, GC) in front of ci.ts's routes.
import { platformFetch, platformScheduled } from "./platform/routes.ts";
export { CI } from "./ci.ts";
export { Platform } from "./platform/registry.ts";
export { GoldenReader } from "./golden-reader.ts";

export default { fetch: platformFetch, scheduled: platformScheduled };
