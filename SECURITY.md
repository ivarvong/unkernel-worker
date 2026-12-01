# Security

unkernel-worker is an experimental personal project. It is not affiliated with Cloudflare or with the unkernel
project, and it is not supported software.

## Reporting a problem

Please report a vulnerability privately, not in a public issue: use GitHub's
[Report a vulnerability](https://github.com/ivarvong/unkernel-worker/security/advisories/new) form, or email
ivar@ivarvong.com. Include what you ran, what happened, and what you expected. Reports are handled on a
best-effort basis.

Problems in the kernel, kwemu or the SDK belong to the
[unkernel fork](https://github.com/ivarvong/unkernel) or to [upstream unkernel](https://github.com/pithings/unkernel).

## Known limits

**Do not run untrusted code on it.** These are known and are not new findings:

- Guests share isolates with each other and with the Worker's secrets (`RUN_TOKEN`, `VM_TOKEN`), the `GOLDEN` R2
  write binding and the CI service binding. An escape from wasm into the host JavaScript is a total compromise.
- A host-side memory blowup in one object resets the other objects in its isolate.
- The fix is a runner Worker with no secrets and no write bindings. It does not exist yet.
- `EGRESS=open` and `E2E_HOOKS` are for trusted operator or test Workers only.

What is in place is listed in the README's [Security](README.md#security) section.
