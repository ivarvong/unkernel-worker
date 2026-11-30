#!/usr/bin/env python3
"""Local TCP proxy that AUTHs to Redis so redis-benchmark argv never contains a password."""
from __future__ import annotations
import os, socket, threading, sys

def _auth_payload(password: str) -> bytes:
    p = password.encode()
    return b"".join([
        b"*2\r\n$4\r\nAUTH\r\n$",
        str(len(p)).encode(),
        b"\r\n",
        p,
        b"\r\n",
    ])

def _pipe(src: socket.socket, dst: socket.socket) -> None:
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except Exception:
        pass
    finally:
        try: dst.shutdown(socket.SHUT_WR)
        except Exception: pass

def _handle(client: socket.socket, upstream_ip: str, upstream_port: int, password: str) -> None:
    up = None
    try:
        up = socket.create_connection((upstream_ip, upstream_port), timeout=30)
        up.settimeout(30)
        up.sendall(_auth_payload(password))
        buf = b""
        while b"\r\n" not in buf:
            chunk = up.recv(256)
            if not chunk:
                return
            buf += chunk
        line, rest = buf.split(b"\r\n", 1)
        if not line.startswith(b"+OK"):
            # Do not include the password or the AUTH payload in any message.
            return
        if rest:
            client.sendall(rest)
        up.settimeout(None)
        client.settimeout(None)
        t1 = threading.Thread(target=_pipe, args=(client, up), daemon=True)
        t2 = threading.Thread(target=_pipe, args=(up, client), daemon=True)
        t1.start(); t2.start()
        t1.join(); t2.join()
    except Exception:
        pass
    finally:
        for s in (client, up):
            try:
                if s: s.close()
            except Exception:
                pass

def start(upstream_ip: str, upstream_port: int, password: str) -> tuple[socket.socket, int]:
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(128)
    port = srv.getsockname()[1]

    def accept_loop() -> None:
        while True:
            try:
                c, _ = srv.accept()
            except OSError:
                break
            threading.Thread(target=_handle, args=(c, upstream_ip, upstream_port, password), daemon=True).start()

    threading.Thread(target=accept_loop, daemon=True).start()
    return srv, port

if __name__ == "__main__":
    print("helper module; not a CLI", file=sys.stderr)
    sys.exit(2)
