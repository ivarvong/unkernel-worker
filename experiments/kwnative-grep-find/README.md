# kwnative-grep-find: GNU `grep` 3.11 and GNU `find` (findutils 4.10.0) on kwlibc (2026-12-04)

Both are built as kwlibc wasm64 programs with `kwcc -O2 -s`, the same versions as Alpine 3.21.10's apk packages
(`grep-3.11-r0`, `findutils-4.10.0-r0`).

## Build (ukbuild container, `/w` = the case-sensitive build volume)
`build-grep-find.sh`, about 70 s for both. `--host=aarch64-linux-musl --disable-nls`.
- grep: `--disable-perl-regexp` (no PCRE; `-G/-E/-F` use gnulib regex + dfa). `HAVE_LIBPCRE` is undefined.
  gnulib's `sigsegv.c` needs `-D__arm64__` for that one object, as diffutils did (`../kwnative-py-lzma-diff`).
- find: kwlibc has no `fork`, and `find/exec.c` `launch()` forks for `-exec`/`-execdir`/`-ok`
  (unpatched: `find: cannot fork: Function not implemented`). `find-exec-spawn.patch` starts the child with
  `posix_spawnp` instead; its file actions (`addopen` /dev/null on fd 0, `addfchdir_np`/`addchdir_np`) do what
  `prep_child_for_exec` did in the forked child, and a spawn failure is reported and counted as exit 1, as the child did.
  The patch is applied to a copy of the source. No other change.
- Two builds from clean gave the same sha256 for both files.

| artifact | B | gzip -9n B (macOS gzip) | sha256 |
|---|---|---|---|
| `grep.kwlibc.wasm` | 293,524 | 111,359 | `d6c80abb449a8d475bc46e53834cb460cfd1c0c5d9105bd599620e7131df354b` |
| `find.kwlibc.wasm` (with `find-exec-spawn.patch`) | 398,283 | 146,247 | `e59d448967951f9de4abb792718a68cb358216047c26ecf548c7b76436204808` |

## Verification (measured, 2026-12-04)
- **Guest:** local `cf dev` (dev-local config plus `WASM_EXEC=1 NATIVE_EXEC=1`), one 64 MiB VM; grep and find in
  temporary native slots 13 and 14, run through the kwrun binfmt. Listed `wasmExec` runs were all `native: true`;
  recycles 0, saveErrors 0.
- **Container:** `Dockerfile.ci` (`ukci17:3.21.10` + apk grep and findutils), arm64, `--cpus 1`, uid 1000.
- **Input:** `t/mktree.sh` makes `tree.tar` (sha `4d593ca4…`, 1,298 entries) from `grep-3.11.tar.xz`: grep's own
  source tree (lib/ src/ tests/ doc/ m4/ …) plus `.hidden/sub/h.c`, an empty dir, an empty file and a binary file.
- `t/gftest.sh` runs 42 cases (26 grep, 16 find), `LC_ALL=C`: `-rn`, `-rnE`, `-rnF` (two), `-rl`, `-rL`, `-rc`,
  `--include`, `--exclude-dir -w`, `-rvc`, `-v`, `-C2`, `-oi`, `-c`, `-x`, BRE interval, ERE backref, `-m -b`,
  binary file with and without `-a`, `-q` match (rc 0) / no match (rc 1) / `-r` no match (rc 1), missing file (rc 2),
  bad regex (rc 2), stdin; find `-type f -name '*.c'`, `-size +10k`, `-maxdepth 2`, `-not -path '*/.*'`, `-type d`,
  `-empty`, `-printf '%s %d %p'`, `-iname -o`, `-prune`, `-mindepth -newer`, `-exec {} +`, `-exec {} \;`,
  `-execdir {} +`, `-exec` of a missing program, `-exec +` with a failing child (rc 1), missing start path (rc 1).
- **Result** (`results/compare.txt`): 42/42 cases equal in exit code, byte count and sha256 of the output.
  For `-r` and find cases the compared output is `LC_ALL=C sort`ed: traversal follows readdir order, which belongs to the
  filesystem (guest /data vs container tmpfs). Unsorted output was equal in 4/23 of those cases.
- **Negative controls** (`results/neg1.txt`): the guest's busybox grep/find through the same script differ from GNU
  in 13/42 cases (so 29 cases do not by themselves tell busybox from GNU). The unpatched find fails every `-exec`
  case with `cannot fork`.

## Not done
- Not deployed, not run in prod; no timing benchmark. PCRE (`grep -P`) is not built. `-ok`/`-okdir` (interactive)
  were not tested. Multibyte locales were not tested (both sides `LC_ALL=C`; musl has no locale data either way).
- `src/native` is gitignored: to ship, bundle the modules with `tools/wasmexec/tools/native-bundle.mjs`.
