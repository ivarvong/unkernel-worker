# Randomness in cloned processes (warm images)

A warm image (src/warm.ts) is a RAM snapshot. Every clone resumes the image's processes with the image's
memory, and that includes each process's userspace random state. The guest kernel reseeds its CRNG on every
restore (arch/wasm calls `add_vmfork_randomness`), so anything that asks the kernel on each call differs per
clone. Anything that buffers or runs its own generator returns the image's next values in every clone.

All results are from 2026-12-01, run locally (`cf dev`, Alpine 3.24 guest, kernel 7.3.4, aarch64 user space,
Node v24.22.3 with the shared OpenSSL 3.5.10, Python 3.14.10). **Measured** means one image and six clones,
probed on the first call after the restore: two clones as restored, two after a `+600 s` clock jump, and two after
a `+7200 s` jump. **Analyzed** means read from source or docs, not run.

## What is copied into clones

| runtime / API | state in the process | clones on the first call after restore | when it diverges by itself | evidence |
|---|---|---|---|---|
| Linux `/dev/urandom`, `getrandom(2)` | kernel | differ | at once (vmfork reseed) | measured |
| Node `crypto.randomBytes`, `getRandomValues`, `randomUUID({disableEntropyCache:true})` | OpenSSL DRBG | **same**; after +600 s the two clones are still the same as each other; after +7200 s they differ | public DRBG: 420 s or 2^16 requests, but it reseeds from the copied primary. Primary: 3600 s or 2^8 reseeds. The fork check uses the pid, which a restore keeps | measured; intervals analyzed (OpenSSL `drbg_local.h`) |
| Node `crypto.randomUUID()`, `globalThis.crypto.randomUUID()` | JS buffer of 128 UUIDs | **same**, also with the OpenSSL shim and after +7200 s | after the 128 buffered UUIDs, and then only if OpenSSL has diverged | measured; batch size analyzed (`lib/internal/crypto/random.js`) |
| Node `crypto.randomInt` | JS buffer, 6 KiB (1024 draws) | **same**, also with the shim | after the buffer drains | measured; size analyzed |
| Node / V8 `Math.random` | xorshift128+, seeded once per isolate | **same** | never | measured |
| Python `os.urandom`, `secrets`, `uuid.uuid4` | none (`getrandom` on each call) | differ | at once | measured |
| Python `ssl.RAND_bytes` | OpenSSL DRBG | **same** (same pattern as Node) | as for OpenSSL | measured |
| Python `random`, `tempfile` names | Mersenne Twister, seeded once (reseeded only at `fork`) | **same** | never | measured |
| busybox ash `$RANDOM` | per-shell LCG | **same** | never | measured |
| musl `getentropy` | none (`getrandom` syscall) | differ | at once | analyzed (musl has no `arc4random` and no vDSO getrandom; symbols checked in the guest) |
| new processes (`node -e`, `openssl rand`, `python3 -c`) | seeded at start | differ | at once | measured |
| OpenSSH, dropbear | per connection | not tested; neither was installed. A new process per connection seeds itself afresh; a long-lived listener's own state was not checked | | not run |
| `/proc/sys/kernel/random/boot_id` | kernel, created on first read | **same** if it was read before the image (measured, 6 clones); differs per clone if nothing had read it yet (measured, one e2e run) | never | measured |
| `/etc/machine-id`, hostname | written by hygiene | differ | at once | measured |

## What stock pi draws from in-process randomness

This comes from reading pi's bundle (`dist/bundle/chunks`, 42 `randomUUID` call sites); it is **analyzed**.
pi was not run in a clone for this note.

- **`randomUUID()`, served from Node's 128-UUID buffer:**
  - session entry ids (`generateId`: `randomUUID().slice(0, 8)`);
  - the OpenAI SDK's `Idempotency-Key` (`stainless-node-retry-<uuid4>`);
  - tool call ids when the model omits them (`call_<uuid4>`);
  - the bash tool's sentinel (`__ANT_CMD_<uuid>_DONE__`);
  - atomic-write temp names (`.tmp-<pid>-<uuid>`; the pid is the same in every clone too);
  - RPC `extension_ui_request` ids.

  Without the fix, two clones of one image produce the same sequence of these for the first 128 calls, and the
  same sequence after that until OpenSSL diverges (by its clock, more than 1 h after the image).
- **Session ids are `uuidv7`:** a millisecond timestamp plus `crypto.getRandomValues`. Without the fix, only the
  timestamp separates two clones. Two clones that create a session in the same millisecond get the same id.
- **`Math.random`** is used for extract temp directory names and glob escape tokens. It is not used for ids.
- **Consequences:**
  - Logs and session files from different clones share entry ids.
  - Any cache or dedup keyed on those ids conflates the clones. That includes an upstream that honours
    `Idempotency-Key`: a clone could be served another clone's response. This was analyzed, not tested against a
    real upstream.
  - The temp-file names collide only on a shared filesystem.

## Mechanisms considered

- **Kernel notification (vmgenid, vDSO getrandom): not available.**
  - The fork builds the vmfork chain under `CONFIG_KW_PARK` but not the vmgenid driver, so userspace gets no uevent.
  - The guest has no `[vdso]` mapping (checked in `/proc/self/maps`).
  - musl does not use vgetrandom (only glibc ≥ 2.41 does).
  - Even with vgetrandom, OpenSSL's DRBG reseeds only on a pid change, a time interval or a request count. It does
    not reseed on a kernel RNG generation change, so a kernel counter alone would not fix OpenSSL users.
  - `MADV_WIPEONFORK` acts on `fork(2)`, not on a whole-machine restore. It does not apply.
- **Reseed from outside (Node's `SIGUSR1` inspector, `Runtime.evaluate`): rejected.**
  - JS has no API that reseeds OpenSSL's DRBG or V8's `Math.random`. Injected code could only replace functions,
    after the program has already captured references (pi does `uuid4 = crypto.randomUUID.bind(crypto)`).
  - It also opens a debug port on which any local process can run code as that user.
  - Python has no external trigger.
- **Image first, generators later: not possible** for a process that is already warm.
- **Preloads present when the process starts: chosen.** The program is not modified.
  - `guest/clonerng/clonerng.so` (`LD_PRELOAD`) interposes OpenSSL's `RAND_bytes`, `RAND_priv_bytes` and their
    `_ex` forms, and answers them from `getrandom(2)`. It fixes Node's `randomBytes`, `getRandomValues`,
    `randomFill`, Python's `ssl.RAND_bytes`, and anything else that calls these through libcrypto's exported
    symbols. The cost is one syscall per call (not measured).
  - `guest/clonerng/clonerng.cjs` (`NODE_OPTIONS=--require=…`) makes `randomUUID()` (node:crypto, its ESM
    export and `globalThis.crypto`) skip the 128-UUID buffer.
- **Policy:** `POST /warm/<name>` first runs a guest check (`CLONE_RNG_CHECK`, as root). It refuses the image
  (409, `unshimmed: [...]`) when a process maps `libcrypto.so` without `clonerng.so`, or when a `node` process lacks
  `clonerng.cjs` in `NODE_OPTIONS`. `allowUnshimmed: true` overrides the refusal; the reply still lists the offenders.
- **Per-clone identity:** hygiene writes `/run/clone-generation` (restores since the image; 1 in a first-level
  clone) and `/run/clone-id` (128 random bits from the host). An application can compare either value with a copy
  it holds in memory to detect that it was restored.

## Not fixed (by choice), and not covered

- `Math.random`, Python's `random`, `tempfile` names and shell `$RANDOM` stay the image's in every clone. None of
  them is for security. A program that needs distinct values per clone must use the crypto APIs, or reseed when
  `/run/clone-id` changes.
- Node's `crypto.randomInt` keeps its own 1024-draw buffer (measured: identical even with the shim).
- Not seen by the check or the shim: OpenSSL linked statically, other TLS or crypto libraries (BoringSSL,
  libsodium, Go's and Rust's userspace generators), and any generator a program keeps itself.
- Whether libcrypto's internal paths (TLS client randoms, key generation) reach the interposed symbols was
  analyzed, not tested. The shim covers them only if those calls go through the exported functions.

## Building a warm image

1. Copy `clonerng.so` (`zig cc -target aarch64-linux-musl -shared -fPIC -O2`) and `clonerng.cjs` to
   `/usr/local/lib`.
2. Start every long-lived program with
   `LD_PRELOAD=/usr/local/lib/clonerng.so NODE_OPTIONS=--require=/usr/local/lib/clonerng.cjs`.
3. Make the image. A 409 lists the processes that were not started that way.
4. Do not derive ids from `Math.random` or Python's `random` in a process that will be cloned.
5. Use `/run/clone-id`, not `boot_id`, as the per-machine identity.

## Test

`./e2e.sh --warm --only warm` runs the `warm` stage, which:
- builds the shim with zig;
- installs nodejs and python3 in the source VM;
- checks that a plain `node` refuses the image;
- starts a node holder and a python holder under the preloads, makes the image and starts two clones;
- asserts that node `randomBytes`, `randomUUID`, `crypto.randomUUID` and `getRandomValues`, and python
  `os.urandom`, `secrets`, `uuid4` and `ssl.RAND_bytes` differ between the clones;
- asserts that `Math.random` and python's `random` are equal;
- asserts that `boot_id` is the image's and that `/run/clone-id` differs.

`E2E_CLONERNG_OFF=1` starts the holders without the preloads and forces the image. The stage then fails with
"node randomBytes is the same in both clones".
