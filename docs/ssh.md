# ssh into a VM (stock OpenSSH client, stock pi)

Off by default. With `SSH_TCP=1` a VM's web kernel runs dropbear on the guest's own loopback (127.0.0.1:22) and the
Worker forwards bytes to it, and only to it, by `vm.connect(22)`. A bare login lands in pi's TUI in a tmux session
that outlives the connection; a command login (`ssh vm -- cmd`) runs the command. Code: `src/ssh.ts`, routes in
`src/index.ts`, client `tools/ssh-ws-proxy.mjs`, e2e stage `ssh`.

## Transports
| transport | path | routing (which VM) |
|---|---|---|
| WebSocket | `GET /vm/<vm>/tcp/22` (RUN_TOKEN; binary frames both ways) → VM Durable Object → `vm.connect(22)` | the URL |
| raw TCP | Worker `connect()` handler (`triggers.connect`) → `VM.sshPump` (one RPC with streamed Readable/Writable) → `vm.connect(22)` | `SSH_PORTS="<listen port>:<vm>,..."`, one VM per listen port |

Any other guest port is refused: `/vm/<vm>/tcp/<port>` returns 403 for every port but 22, and `sshPump` always
connects to 22. The Redis listeners (`REDIS_PORTS`) are unchanged.

**Routing limitation (raw TCP).** A TCP connection carries no host name before the ssh handshake, so the Worker
cannot tell VMs apart on one port. This change maps one listen port to one VM, which is enough for a spike and not for
a product. A product needs one of:
- one public port per VM (does not scale; each needs its own listener);
- the WebSocket transport with the VM id in the URL (this change; works through HTTP-only front doors);
- a jump host: `ssh -J gateway vm-<id>`, where the gateway is a small ssh server in front of the VMs that terminates
  the first hop and opens `direct-tcpip` to the named VM (it sees the target name, never the inner session);
- a username-encoded VM id (`ssh <vm>+user@host`) read by a pre-auth shim. The username is inside the encrypted
  transport, so the shim must be an ssh server itself (it terminates the outer session), which is the jump-host design.

## Setup (once per VM, or once per warm image)
1. Packages on the VM's disk, through `POST /vm/<vm>/web/exec` (stock Alpine packages; on some networks the guest's
   TLS to the mirror fails, hence http):
   ```sh
   sudo sed -i 's#^https://#http://#' /etc/apk/repositories
   sudo apk add dropbear tmux nodejs ncurses-terminfo-base
   ```
   pi: stock `@earendil-works/pi-coding-agent` unpacked at `/opt/pi-coding-agent` (for example a tarball uploaded
   with `PUT /run/<vm>/file?path=/home/user/pi.tgz`, then `sudo tar -xzf /home/user/pi.tgz -C /opt`).
2. `POST /vm/<vm>/ssh {"authorizedKey": "ssh-ed25519 AAAA... comment"}` (RUN_TOKEN). It writes the guest scripts,
   pi's config (provider `gw` at the LLM gateway address, a dummy key, model `SSH_PI_MODEL` or the Workers AI model),
   the ONE authorized key (forced command `ssh-session`, no port/agent/X11 forwarding), makes a host key if there is
   none, and (re)starts dropbear (`-s` no passwords, `-w` no root, `-j -k` no forwarding). A second call replaces the
   key. The reply:
   ```json
   {"ok":true,"vm":"<vm>","hostKey":"ssh-ed25519 AAAA...","hostKeyFingerprint":"SHA256:...",
    "authorizedKeyFingerprint":"SHA256:...","knownHosts":"vm-<vm> ssh-ed25519 AAAA...","hostKeyAlias":"vm-<vm>",
    "model":"gw/...","pi":true,"boot":{...},"ms":...}
   ```
   Save `knownHosts` to a known_hosts file and connect with `HostKeyAlias=vm-<vm>`, `StrictHostKeyChecking=yes`.

## Use
WebSocket (any front door that passes WebSockets):
```sh
export SSH_WS_TOKEN_FILE=<file holding RUN_TOKEN>          # sent as "authorization: Bearer ..."
export SSH_WS_HEADERS_FILE=<file with extra "name: value" lines>   # optional, e.g. an access proxy's header
ssh -i <your key> -o UserKnownHostsFile=<known_hosts> -o HostKeyAlias=vm-<vm> \
    -o ProxyCommand="node tools/ssh-ws-proxy.mjs wss://<worker host>/vm/<vm>/tcp/22" user@vm-<vm>
```
Raw TCP (a listener that reaches the Worker's `connect()` handler, e.g. `cf dev` with
`triggers.connect({ protocol: "tcp", port: 2222, address: "127.0.0.1" })` and `SSH_PORTS="2222:<vm>"`):
```sh
ssh -p 2222 -i <your key> -o UserKnownHostsFile=<known_hosts> -o HostKeyAlias=vm-<vm> user@127.0.0.1
```
- Bare login: pi's TUI. Detach by closing the connection (or tmux's prefix `C-b d`); the next login re-attaches the
  same pi. tmux's status bar is off; window size follows the latest client (SIGWINCH works).
- `ssh ... -- 'pi -p "question"'`: one-shot pi. Quote the whole command (ssh joins its arguments with spaces). With
  `-p` and no tty on stdin, pi reads no stdin (it would otherwise wait for EOF).
- `ssh ... -- 'cmd'`: any command as `user`.

## Warm images
`POST /warm/<name> {vm}` first stops dropbear and deletes the host keys and the authorized key in the guest
(`ssh-down`), so no sshd process, host private key or authorized key goes into the image. A tmux session with pi in
it does go in (start it before the image: `tmux new-session -d -s pi -x 120 -y 40 /usr/local/bin/pi`). A clone's
first restore (`ssh_clone` flag set by `/warm/<name>/clone`) drops any authorized key and makes a NEW host key
(`ssh-up regen`); the clone then needs `POST /vm/<clone>/ssh` with the user's key, whose reply carries the clone's
own host key. A VM's own resume keeps its host key (it is on the disk), so a pinned key stays valid.

**Session lifetime.** The tmux session and pi live in guest memory. They survive a disconnect, idle time while the
kernel runs, and a graceful stop (RAM snapshot, then restore). They do not survive an abrupt Durable Object restart
whose last RAM snapshot is older than the disk (seen after a redeploy: `snapSkip: gen-mismatch`, cold boot); the next
login then starts a new pi.

## Security notes
- Authentication is the ssh key, end to end: the Worker forwards ciphertext and never sees the session. Only the
  public key is sent (in the prepare request) and stored (the guest's `authorized_keys`).
- Who can do what with the URL alone: nothing. `/vm/<vm>/ssh` and `/vm/<vm>/tcp/22` need RUN_TOKEN. With RUN_TOKEN
  (an operator credential) but without the user's private key, a caller reaches dropbear's pre-auth surface on that
  VM and can replace the VM's authorized key (prepare), which is the operator's power today anyway (RUN_TOKEN also
  runs commands on any VM). A per-VM connect credential would narrow that; not in this change.
- The guest cannot reach the Worker's credentials through this path; the LLM gateway still injects the model
  credential in the Worker, and the per-VM request and token budgets (`LLM_BUDGET`, `LLM_TOKEN_BUDGET`) still apply
  to pi's requests from an ssh session.
- One ssh connection keeps the web kernel in flight (it is not idle-stopped while connected). A connection does not
  take the VM from a `/run/` or a job; `sshPump` refuses while one runs.
