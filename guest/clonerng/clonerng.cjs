// SPDX-License-Identifier: MIT
// clonerng.cjs: Node.js preload for processes that a warm image keeps running (docs/clone-rng.md). Start the
// program with NODE_OPTIONS=--require=/usr/local/lib/clonerng.cjs (and LD_PRELOAD=/usr/local/lib/clonerng.so).
// Node's randomUUID() (node:crypto and globalThis.crypto) hands out UUIDs from a JS-side buffer of 128 filled
// ahead of time; a clone inherits that buffer, so its next UUIDs are the image's. This makes every call draw
// fresh bytes from OpenSSL (the shim answers those from getrandom(2)). Not covered: crypto.randomInt (its own
// JS cache, 1024 draws) and Math.random (V8's xorshift128+, seeded once): neither is reseeded after a restore.
"use strict";
const c = require("node:crypto");
const original = c.randomUUID;
const uuid = () => original({ disableEntropyCache: true });
c.randomUUID = uuid;
Object.defineProperty(globalThis.crypto, "randomUUID", { value: uuid, configurable: true, writable: true, enumerable: true });
require("node:module").syncBuiltinESMExports(); // `import { randomUUID } from "node:crypto"` sees the wrapper too
