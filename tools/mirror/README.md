# Static git mirrors

A guest prepares a public repository once; afterwards a clone is a download of static, content-addressed files
from R2 behind Workers Cache. No per-clone compute beyond the cache.

Off by default. Turn on with `MIRROR=1` (Worker var) and a `MIRROR_TOKEN` secret (at least 16 bytes) for uploads.

## Prepare (in a guest, via the job API)

Upload `prepare.sh` into a VM (`PUT /run/<vm>/file?path=/home/user/prepare.sh`), install `git` and `curl`, then:

    POST /job/<vm> {"cmds": ["cd /home/user && MIRROR_TOKEN=<token> sh prepare.sh https://github.com/<org>/<repo> github.com/<org>/<repo>"], "timeoutSec": 1800}

With host functions (`NATIVE_FN=1`, tools/nativefn/README.md), add `GIT_EXEC_PATH=/home/user/kwgit GIT=/home/user/kwgit/git`.

The script fetches branches and tags (not `refs/pull/*`) into a bare repo, `git repack -a -d` (deltas reused from
the transfer; no `-f`), `pack-refs --all`, `update-server-info`, `git bundle create --all`, and uploads through the
guest's sink at `http://192.0.2.82/<host>/<org>/<repo>.git/<file>` (PUT, `x-mirror-token`, `x-sha256`; R2 checks
the sha256; at most 2 GiB per object; only the files of the layout below). A second run fetches into the same
workdir, packs only the new objects (`repack -d`) and uploads only new packs.

Publish order: packs and the bundle first, then `objects/info/packs`, `packed-refs`, `info/refs`, `HEAD`,
`manifest.json`, so a reader never sees refs whose pack is not there yet.

## Layout (R2 key `mirror/<host>/<org>/<repo>.git/<file>`)

| file | cache-control |
|---|---|
| `objects/pack/pack-<sha1>.{pack,idx}`, `bundles/<sha256>.bundle` | `public, max-age=31536000, immutable` |
| `HEAD`, `info/refs`, `objects/info/packs`, `packed-refs`, `manifest.json` | `public, max-age=0, must-revalidate` |
| `objects/xx/<38 hex>` (loose objects never exist) | 404, `public, max-age=86400` |

Pointers are never served from a TTL: cached copies of `info/refs` and `objects/info/packs` would age
independently and a client could see new refs with an old packs list.

## Serve

`GET`/`HEAD /git/<host>/<org>/<repo>.git/<file>` is read-only and needs no token. The default entrypoint (uncached)
forwards to the `GitMirror` entrypoint (Workers Cache on), which returns full 200s; the cache answers `Range` itself.
Objects over 512 MiB (the cacheable size limit at launch) are served `no-store`, and a `Range` request for one is
answered by the default entrypoint from R2 directly (206).

## Clone

    git -c http.version=HTTP/1.1 clone https://<worker-host>/git/github.com/<org>/<repo>.git
    git clone --bundle-uri=https://<worker-host>/git/github.com/<org>/<repo>.git/bundles/<sha256>.bundle https://github.com/<org>/<repo>

`<sha256>` is `bundle.sha256` in `manifest.json`. `http.version=HTTP/1.1`: git 2.50.1's dumb-HTTP walker stalled over
HTTP/2 after its burst of loose-object probes (it never requested `objects/info/packs`); over HTTP/1.1 it clones.

Dumb HTTP cannot do shallow (`--depth`: "dumb http transport does not support shallow capabilities") or partial
clones (`--filter` is ignored: a full clone).

## Clone from inside a guest

With MIRROR=1 the guest reaches the mirror at `http://192.0.2.83/git/<host>/<org>/<repo>.git` (mirror.ts
`mirrorReadConn`): plain HTTP/1.1 with keep-alive, answered by the cached GitMirror entrypoint inside the same
Worker, so a clone never leaves Cloudflare and needs no TLS in the guest:

```sh
git clone http://192.0.2.83/git/github.com/tj/commander.js.git
```

## Caching of the pointer files

`objects/info/packs` is revalidated on every read; `info/refs`, `packed-refs`, `HEAD` and `manifest.json` are cached
for 30 s (`POINTER_TTL_S`). A refresh only adds packs and publishes the packs list before the refs, so refs up to 30 s
old always resolve against the fresher packs list. A refresh is visible to clients within 30 s.

## HTTP/2

Stock git with an HTTP/2-capable libcurl can stall on a dumb-HTTP clone: the trace shows
`nghttp2_session_mem_recv() returned -902: The user callback function failed` right after a loose-object 404 on a
multiplexed connection, and the other streams on that connection never complete (seen with libcurl 8.7.1). It is a
client-side failure (libcurl's fail-on-error handling on a multiplexed stream), not the server. Use
`git -c http.version=HTTP/1.1 clone ...`. The guest route is HTTP/1.1 only.
