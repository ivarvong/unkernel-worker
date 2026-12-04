# knode (experimental, off by default)

`knode script.js|script.ts|-e code [args]` runs a Node.js program's JavaScript on the host's V8, in a Worker Loader
isolate built at run time; the guest process stays as its proxy for files, processes, sockets, stdio and the exit code
over AF_VSOCK port 1030. Host side: `src/knode/host.ts` (session, fetch batching, caches), `src/knode/esm.ts` (ESM graph
and sucrase transforms), `src/knode/rt.js` (the runtime inside the isolate; `node tools/knode/gen-rt.mjs` regenerates
`rt.gen.ts` after an edit). Enable with a `LOADER` binding and `KNODE=1`.

- `knode.c`: the guest agent, `zig cc -target aarch64-linux-musl -Os -static -s knode.c -o knode`.
- `knode`: that binary, sha256 `3245d287ed4cf60897901900ee3310e921f08f707c83761fa14b7920a781d8b7` (52,816 bytes).
  Put it in a guest with `PUT /run/<vm>/file?path=/home/user/.local/bin/knode`.
- Test: `./e2e.sh --knode --only knode` (same scripts under interpreted node and knode; output and exit code must match).
