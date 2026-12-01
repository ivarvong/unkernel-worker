// SPDX-License-Identifier: MIT
/**
 * SSH into a VM's web kernel (off unless SSH_TCP=1; docs/ssh.md).
 *
 * The guest runs dropbear on its own loopback, 127.0.0.1:22: key-only (-s), no root login (-w), no port forwarding
 * (-j -k). Every login is the forced command `ssh-session` (authorized_keys command=): a bare login attaches the
 * tmux session "pi" (stock pi's TUI, started on first use), a command runs as given. The Worker reaches guest :22
 * only through vm.connect(22), from the connect() handler (raw TCP, one VM per listen port) or from the WebSocket
 * route GET /vm/<id>/tcp/22. No other guest port is forwarded by this path.
 *
 * Keys: the authorized key is a request field of POST /vm/<id>/ssh and is written to the guest then; host keys are
 * made in the guest (dropbearkey), per VM. A warm image is taken with dropbear stopped and with no host or
 * authorized key on disk (sshStripScript); a clone's first restore makes a new host key (sshResumeScript(true)).
 */

/** The only guest port the ssh forward reaches. */
export const SSH_GUEST_PORT = 22;

export type SshKeyType = "ssh-ed25519" | "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" | "ssh-rsa";
const KEY_TYPES: ReadonlySet<string> = new Set<SshKeyType>(["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]);

export type SshPublicKey = { readonly type: SshKeyType; readonly blob: string };
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function b64bytes(s: string): Uint8Array | null {
	try { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); } catch { return null; }
}

/** One OpenSSH public key line: "<type> <base64 blob> [comment]". The comment is dropped; the blob must name its type. */
export function parsePublicKey(line: string): Parsed<SshPublicKey> {
	const m = /^(\S+) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(line.trim());
	if (!m || line.length > 8192) return { ok: false, error: "authorizedKey: one OpenSSH public key line" };
	const [, type, blob] = m as unknown as [string, string, string];
	if (!KEY_TYPES.has(type)) return { ok: false, error: `authorizedKey: type must be one of ${[...KEY_TYPES].join(", ")}` };
	const raw = b64bytes(blob);
	const n = raw && raw.length >= 4 ? ((raw[0]! << 24) | (raw[1]! << 16) | (raw[2]! << 8) | raw[3]!) >>> 0 : -1;
	const named = raw && n === type.length ? new TextDecoder().decode(raw.subarray(4, 4 + n)) : "";
	return named === type ? { ok: true, value: { type: type as SshKeyType, blob } } : { ok: false, error: "authorizedKey: the key blob does not match its type" };
}

/** OpenSSH's fingerprint of a public key line: "SHA256:" + unpadded base64 of sha256(blob). */
export async function fingerprint(key: SshPublicKey): Promise<string> {
	const raw = b64bytes(key.blob) ?? new Uint8Array();
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
	return `SHA256:${btoa(String.fromCharCode(...d)).replace(/=+$/, "")}`;
}

/** The guest's host public key line from a script's output (the last "ssh-ed25519 ..." line). */
export function hostKeyFrom(out: string): SshPublicKey | null {
	const lines = out.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("ssh-ed25519 "));
	const p = lines.length ? parsePublicKey(lines[lines.length - 1]!) : null;
	return p && p.ok ? p.value : null;
}

const PI = "/opt/pi-coding-agent/dist/bundle/cli.js";

/** /usr/local/sbin/ssh-up [regen|restart]: a host key if there is none (regen: always a new one), then dropbear. */
const SSH_UP = `#!/bin/sh
K=/etc/dropbear/dropbear_ed25519_host_key P=/run/dropbear.pid
mkdir -p /etc/dropbear /run
[ "$1" = regen ] && rm -f /etc/dropbear/dropbear_*_host_key
[ -s $K ] || dropbearkey -t ed25519 -f $K >/dev/null 2>&1
up() { [ -f $P ] && kill -0 "$(cat $P)" 2>/dev/null; }
if up && [ -n "$1" ]; then kill "$(cat $P)"; i=0; while up && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; fi
up || dropbear -s -w -j -k -p 127.0.0.1:22 -r $K -P $P
dropbearkey -y -f $K | grep '^ssh-ed25519 '
`;

/** /usr/local/sbin/ssh-down: stop dropbear; remove the host keys and the authorized key (before a warm image). */
const SSH_DOWN = `#!/bin/sh
P=/run/dropbear.pid
[ -f $P ] && kill "$(cat $P)" 2>/dev/null; rm -f $P
rm -f /etc/dropbear/dropbear_*_host_key /home/user/.ssh/authorized_keys
echo ssh=down
`;

/** The forced command of every login. A command runs as given; a bare login attaches (or starts) pi's session. */
const SSH_SESSION = `#!/bin/sh
# dropbear's default PATH is /usr/bin:/bin.
export PATH=/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin
cd "$HOME"
if [ -n "$SSH_ORIGINAL_COMMAND" ]; then exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"; fi
# tmux needs terminfo for the client's TERM; fall back to xterm-256color for terminals the guest does not know.
t=$(printf %.1s "$TERM")
[ -n "$TERM" ] && { [ -e "/usr/share/terminfo/$t/$TERM" ] || [ -e "/etc/terminfo/$t/$TERM" ]; } || export TERM=xterm-256color
exec tmux -u new-session -A -s pi /usr/local/bin/pi
`;

/** /usr/local/bin/pi: stock pi on the LLM gateway's model; `-p` with a non-tty stdin reads no stdin (no hang on EOF). */
function piWrapper(model: string): string {
	return `#!/bin/sh
export PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 NODE_COMPILE_CACHE=$HOME/.cache/ncc
for a in "$@"; do case "$a" in -p|--print) [ -t 0 ] || exec node ${PI} --model ${JSON.stringify(model)} --thinking low "$@" < /dev/null;; esac; done
exec node ${PI} --model ${JSON.stringify(model)} --thinking low "$@"
`;
}

const TMUX_CONF = `set -g status off
set -g default-terminal tmux-256color
set -as terminal-features ',*:RGB'
set -s escape-time 10
set -s extended-keys on
set -s extended-keys-format csi-u
set -g window-size latest
set -g history-limit 5000
`;

/** pi's provider "gw": the gateway address in the guest, a dummy key (the Worker injects the real one or binds AI). */
function modelsJson(model: string): string {
	return JSON.stringify({ providers: { gw: { baseUrl: "http://192.0.2.81/v1", api: "openai-completions", apiKey: "dummy-not-a-secret", models: [{ id: model, contextWindow: 128000, maxTokens: 4096 }] } } });
}

function put(path: string, body: string, mode: string, owner = "root:root"): string {
	return `printf %s ${btoa(body)} | base64 -d > ${path}; chmod ${mode} ${path}; chown ${owner} ${path}`;
}

/**
 * Root script for POST /vm/<id>/ssh: the guest scripts, pi's config, the one authorized key (forced command, no
 * forwarding), then ssh-up. Needs dropbear, tmux and pi on the disk already (docs/ssh.md setup). Prints the host key.
 */
export function sshPrepareScript(key: SshPublicKey, model: string): string {
	const ak = `command="/usr/local/bin/ssh-session",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ${key.type} ${key.blob}\n`;
	return [
		"set -e",
		`for b in dropbear dropbearkey tmux; do command -v $b >/dev/null || { echo "missing $b (docs/ssh.md setup)"; exit 3; }; done`,
		// Without pi (and node) a command login still works; a bare login's session then ends at once.
		`test -f ${PI} && command -v node >/dev/null && echo pi=ok || echo pi=absent`,
		put("/usr/local/sbin/ssh-up", SSH_UP, "755"),
		put("/usr/local/sbin/ssh-down", SSH_DOWN, "755"),
		put("/usr/local/bin/ssh-session", SSH_SESSION, "755"),
		put("/usr/local/bin/pi", piWrapper(`gw/${model}`), "755"),
		put("/etc/tmux.conf", TMUX_CONF, "644"),
		// dropbear refuses a locked account ("!" password); "*" is no password at all, which -s refuses anyway.
		"sed -i 's/^user:![^:]*:/user:*:/' /etc/shadow",
		"install -d -m 700 -o user -g user /home/user/.ssh /home/user/.pi /home/user/.pi/agent /home/user/.cache",
		put("/home/user/.pi/agent/models.json", modelsJson(model), "644", "user:user"),
		put("/home/user/.ssh/authorized_keys", ak, "600", "user:user"),
		"/usr/local/sbin/ssh-up restart",
	].join("\n");
}

/** Root script after a web kernel restore: a clone's first restore makes a new host key; a VM's own resume keeps it. */
export function sshResumeScript(clone: boolean): string {
	return `test -x /usr/local/sbin/ssh-up || { echo ssh=absent; exit 0; }\n${clone ? "rm -f /home/user/.ssh/authorized_keys\n/usr/local/sbin/ssh-up regen" : "/usr/local/sbin/ssh-up"}`;
}

/** Root script on a cold boot: start dropbear if this disk was prepared. */
export const SSH_BOOT_SCRIPT = "test -x /usr/local/sbin/ssh-up && /usr/local/sbin/ssh-up || echo ssh=absent";

/** Root script before a warm image is taken: no running sshd, host key or authorized key goes into the image. */
export const SSH_STRIP_SCRIPT = "test -x /usr/local/sbin/ssh-down && /usr/local/sbin/ssh-down || echo ssh=absent";

/** SSH_PORTS "2222:vmA,2223:vmB": the Worker's TCP listen port -> the VM id it forwards to (raw TCP has no name). */
export function parseSshPorts(s: string | undefined): ReadonlyMap<number, string> {
	const m = new Map<number, string>();
	for (const part of (s ?? "").split(",")) {
		const r = /^\s*(\d{1,5}):([A-Za-z0-9_-]{1,64})\s*$/.exec(part);
		if (r) m.set(Number(r[1]), r[2]!);
	}
	return m;
}
