# Contributing

This is a personal experiment, so changes may be declined or left open. Small fixes and bug reports are welcome.

- Follow [Setup](README.md#setup); `src/unkernel.wasm` comes from `./fetch-kernel.sh`.
- `npm run typecheck` must not report errors beyond the existing set listed in the README.
- `./e2e.sh` (local, about 3 minutes) must pass; say which stages you ran.
- Kernel, kwemu and SDK changes go to the [unkernel fork](https://github.com/ivarvong/unkernel).
- New source files carry an SPDX header (`MIT` unless derived from GPL code). See [License](README.md#license).
- Security problems: [SECURITY.md](SECURITY.md), not a public issue.
