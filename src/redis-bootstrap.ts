// SPDX-License-Identifier: MIT
// Guest bootstrap and Redis RESP helpers for the Redis-as-a-service PoC.
// requirepass is passed in at runtime and must not be logged.

import type { KernelInstance } from "../unkernel/js/core/instance.ts";

export const DEFAULT_MAXMEMORY = "64mb";

/** start.sh without secrets; uses /data/redis/requirepass if present. */
export const START_SH = `#!/bin/sh
LOG=/data/web/start.log
mkdir -p /data/redis /data/web/www/cgi-bin
if [ -f /data/redis/appendfsync.mode ] && [ -f /data/redis/redis.conf ]; then
  mode=$(cat /data/redis/appendfsync.mode)
  sed -i "s/^appendfsync .*/appendfsync $mode/" /data/redis/redis.conf
fi
echo "start.sh begin uptime=$(cat /proc/uptime)" >> "$LOG"
cli() {
  if [ -s /data/redis/requirepass ]; then
    redis-cli --no-auth-warning -a "$(cat /data/redis/requirepass)" "$@"
  else
    redis-cli "$@"
  fi
}
wait_redis() {
  i=0
  while [ "$i" -lt 2400 ]; do
    r=$(cli ping 2>/dev/null || true)
    if [ "$r" = "PONG" ]; then
      echo "redis PONG after $i tries" >> "$LOG"
      return 0
    fi
    i=$((i + 1))
    sleep 0.05
  done
  echo "redis not ready: [$r]" >> "$LOG"
  return 1
}
if ! cli ping 2>/dev/null | grep -q PONG; then
  echo "launching redis-server" >> "$LOG"
  redis-server /data/redis/redis.conf
  wait_redis || { echo "redis failed"; tail -50 /data/redis/redis.log >> "$LOG"; }
fi
if [ -f /data/redis/appendfsync.mode ]; then
  mode=$(cat /data/redis/appendfsync.mode)
  cli CONFIG SET appendfsync "$mode" >/dev/null 2>&1 || true
  echo "appendfsync $mode" >> "$LOG"
fi
echo "start.sh end uptime=$(cat /proc/uptime)" >> "$LOG"
echo start_ok
`;

export function redisConf(maxmemory: string, requirepass: string): string {
	const lines = [
		"bind 127.0.0.1",
		"port 6379",
		"daemonize yes",
		"supervised no",
		"pidfile /data/redis/redis.pid",
		"logfile /data/redis/redis.log",
		"dir /data/redis",
		"dbfilename dump.rdb",
		"appendonly yes",
		"appendfilename \"appendonly.aof\"",
		"appendfsync no",
		"save \"\"",
		"protected-mode yes",
		"timeout 0",
		"tcp-keepalive 300",
		`maxmemory ${maxmemory || DEFAULT_MAXMEMORY}`,
		"maxmemory-policy noeviction",
	];
	if (requirepass) lines.push(`requirepass ${requirepass}`);
	return lines.join("\n") + "\n";
}

export function encodeResp(args: string[]): Uint8Array {
	const enc = new TextEncoder();
	const chunks: Uint8Array[] = [];
	chunks.push(enc.encode(`*${args.length}\r\n`));
	for (const a of args) {
		const b = enc.encode(a);
		chunks.push(enc.encode(`$${b.length}\r\n`), b, enc.encode("\r\n"));
	}
	const n = chunks.reduce((s, c) => s + c.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const c of chunks) { out.set(c, o); o += c.length; }
	return out;
}

/** Parse one complete RESP value; returns [value, rest] or null if incomplete. */
export function parseResp(buf: Uint8Array): [unknown, Uint8Array] | null {
	const dec = new TextDecoder();
	if (buf.length < 1) return null;
	const nl = buf.indexOf(0x0a);
	if (nl < 1 || buf[nl - 1] !== 0x0d) return null;
	const line = dec.decode(buf.subarray(0, nl - 1));
	const rest = buf.subarray(nl + 1);
	const t = line[0];
	const body = line.slice(1);
	if (t === "+" || t === "-" || t === ":") {
		if (t === ":") return [Number(body), rest];
		if (t === "-") return [{ error: body }, rest];
		return [body, rest];
	}
	if (t === "$") {
		const n = Number(body);
		if (n < 0) return [null, rest];
		if (rest.length < n + 2) return null;
		return [dec.decode(rest.subarray(0, n)), rest.subarray(n + 2)];
	}
	if (t === "*") {
		const n = Number(body);
		if (n < 0) return [null, rest];
		let cur = rest;
		const arr: unknown[] = [];
		for (let i = 0; i < n; i++) {
			const got = parseResp(cur);
			if (!got) return null;
			arr.push(got[0]);
			cur = got[1];
		}
		return [arr, cur];
	}
	return [{ error: `bad RESP ${t}` }, rest];
}

export function b64(s: string): string {
	const b = new TextEncoder().encode(s);
	let bin = "";
	for (const x of b) bin += String.fromCharCode(x);
	return btoa(bin);
}

/** Install redis + write conf/start.sh if the disk does not already have them. */
export async function bootstrapRedis(
	vm: KernelInstance,
	opts: { requirepass: string; maxmemory: string; log: (m: string) => void },
): Promise<{ installed: boolean; detail: string }> {
	// A disk provisioned for another web app (docs/fastapi/README.md: its own /data/web/start.sh) is left alone.
	const check = await vm.exec("/bin/sh", ["-c", "test -f /data/web/start.sh && ! grep -q redis /data/web/start.sh && echo other; test -x /usr/bin/redis-server && test -f /data/web/start.sh && echo ready || echo missing"], { maxBuffer: 4096 });
	if ((check.stdout || "").includes("other")) return { installed: false, detail: "another app's start.sh" };
	if ((check.stdout || "").includes("ready")) return { installed: false, detail: "already provisioned" };
	opts.log("bootstrap: installing redis");
	const confB64 = b64(redisConf(opts.maxmemory, opts.requirepass));
	const startB64 = b64(START_SH);
	const passB64 = opts.requirepass ? b64(opts.requirepass) : "";
	// apk + write files. The requirepass is only in a base64 blob; do not log stdout that might echo it.
	const script =
		"set -e; " +
		"sudo mkdir -p /data/redis /data/web; sudo chown -R user:user /data/redis /data/web 2>/dev/null || true; " +
		"grep -q community /etc/apk/repositories || echo https://dl-cdn.alpinelinux.org/alpine/v3.24/community | sudo tee -a /etc/apk/repositories >/dev/null; " +
		"sudo apk update -q; sudo apk add -q redis busybox-extras; " +
		`printf %s ${confB64} | base64 -d > /data/redis/redis.conf; ` +
		`printf %s ${startB64} | base64 -d > /data/web/start.sh; chmod 755 /data/web/start.sh; ` +
		(passB64 ? `printf %s ${passB64} | base64 -d > /data/redis/requirepass; chmod 600 /data/redis/requirepass; ` : "rm -f /data/redis/requirepass; ") +
		"echo no > /data/redis/appendfsync.mode; redis-server --version; echo bootstrap_ok";
	const r = await vm.exec("/bin/sh", ["-c", script], { maxBuffer: 1 << 16 });
	const out = ((r.stdout || "") + (r.stderr || "")).replace(opts.requirepass, "[redacted]");
	if (r.exitCode !== 0 && !out.includes("bootstrap_ok")) {
		throw new Error(`bootstrap failed (${r.exitCode}): ${out.slice(-500)}`);
	}
	opts.log(`bootstrap: ${out.trim().slice(-200)}`);
	return { installed: true, detail: "installed" };
}
