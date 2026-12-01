# SPDX-License-Identifier: MIT
# A tiny FastAPI + asyncpg app for the unkernel FastAPI PoC (docs/fastapi/README.md).
# Postgres is reached over its Unix socket; PGHOST/PGDATABASE/PGUSER come from start.sh.
import asyncio
import contextvars
import json
import os
import time
from contextlib import asynccontextmanager

import asyncpg
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel, Field

try:
    import orjson
except ImportError:  # py3-orjson not installed (older provision): stdlib json
    orjson = None

pool: asyncpg.Pool | None = None
# The previous request path, kept for same-process A/B (header x-bench-arm: old): a pool with asyncpg's default reset
# on release (one extra round trip to Postgres per query) and FastAPI's own serialization (jsonable_encoder).
pool_old: asyncpg.Pool | None = None
_old: contextvars.ContextVar[bool] = contextvars.ContextVar("uk_old", default=False)
# Same-process A/B arms (x-bench-arm: nofast / pool), see Fast and q().
_arm: contextvars.ContextVar[bytes] = contextvars.ContextVar("uk_arm", default=b"")
# One persistent connection for the hot queries (no pool acquire/release per query); queries queue on a lock.
_con: asyncpg.Connection | None = None
_con_lock = asyncio.Lock()
_pgkw: dict = {}


async def _no_reset(con):
    """Release without asyncpg's reset query (pg_advisory_unlock_all; CLOSE ALL; UNLISTEN *; RESET ALL): this app
    sets no session state, takes no advisory locks and never LISTENs; open transactions are still rolled back."""


def out(obj, status: int = 200):
    """JSON straight to bytes (orjson), skipping FastAPI's jsonable_encoder walk; the old arm returns the object."""
    if _old.get():
        return obj
    body = orjson.dumps(obj) if orjson else json.dumps(obj, separators=(",", ":")).encode()
    return Response(body, status_code=status, media_type="application/json")

# Tracing (docs/fastapi/otel/README.md): a request with a W3C traceparent gets its spans back in the x-uk-spans
# response header, [name, start ns, end ns, attrs] on CLOCK_MONOTONIC; the host joins them to the trace. No
# OpenTelemetry SDK: at interpreted-aarch64 speed it would cost more than the request. Untraced requests pay one
# header scan.
_spans: contextvars.ContextVar[list | None] = contextvars.ContextVar("uk_spans", default=None)
_now = time.monotonic_ns


class Traced:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        tp = arm = None
        for k, v in scope["headers"]:
            if k == b"traceparent":
                tp = v
            elif k == b"x-bench-arm":
                arm = v
        if arm is not None and arm != b"old":
            tok_arm = _arm.set(arm)
            try:
                return await self.__call__({**scope, "headers": [h for h in scope["headers"] if h[0] != b"x-bench-arm"]}, receive, send)
            finally:
                _arm.reset(tok_arm)
        if arm == b"old":
            tok_old = _old.set(True)
            try:
                return await self.__call__({**scope, "headers": [h for h in scope["headers"] if h[0] != b"x-bench-arm"]}, receive, send)
            finally:
                _old.reset(tok_old)
        if tp is None:
            return await self.app(scope, receive, send)
        t0 = _now()
        spans: list = []
        tok = _spans.set(spans)

        async def send2(msg):
            if msg["type"] == "http.response.start":
                t1 = _now()
                spans.append(["asgi " + scope["method"] + " " + scope["path"], t0, t1, {"http.status_code": msg["status"]}])
                msg = {**msg, "headers": [*msg.get("headers", []), (b"x-uk-spans", json.dumps({"tp": tp.decode(), "pid": os.getpid(), "spans": spans}, separators=(",", ":")).encode())]}
            await send(msg)

        try:
            await self.app(scope, receive, send2)
        finally:
            _spans.reset(tok)


async def q(kind: str, sql: str, *args):
    """pool.fetch/fetchrow with a span (pool acquire + the query round trip to Postgres) when traced."""
    spans = _spans.get()
    t = _now() if spans is not None else 0
    if _old.get() or _arm.get() == b"pool" or not USE_CON:
        p = pool_old if _old.get() else pool
        r = await (p.fetch if kind == "fetch" else p.fetchrow)(sql, *args)
    else:
        r = await _con_q(kind, sql, args)
    if spans is None:
        return r
    spans.append(["pg " + sql.split(None, 1)[0].upper(), t, _now(), {"db.system": "postgresql", "db.statement": sql}])
    return r


USE_CON = os.environ.get("PG_ONE_CON", "1") != "0"


async def _con_q(kind: str, sql: str, args):
    """The query on the persistent connection, reconnecting once if Postgres dropped it."""
    global _con
    async with _con_lock:
        for attempt in (0, 1):
            try:
                if _con is None or _con.is_closed():
                    _con = await asyncpg.connect(**_pgkw)
                return await (_con.fetch if kind == "fetch" else _con.fetchrow)(sql, *args)
            except (asyncpg.exceptions.ConnectionDoesNotExistError, asyncpg.exceptions.InterfaceError, ConnectionError):
                if attempt:
                    raise
                _con = None


def handler(name: str):
    """A span over the endpoint function itself (FastAPI's parsing and serialization fall outside it)."""
    def wrap(fn):
        import functools

        @functools.wraps(fn)
        async def inner(*a, **k):
            spans = _spans.get()
            if spans is None:
                return await fn(*a, **k)
            t = _now()
            try:
                return await fn(*a, **k)
            finally:
                spans.append(["handler " + name, t, _now(), {}])
        return inner
    return wrap


@asynccontextmanager
async def lifespan(_: FastAPI):
    global pool, pool_old, _con
    kw = _pgkw
    kw.update(host=os.environ.get("PGHOST", "/run/postgresql"), database=os.environ.get("PGDATABASE", "app"), user=os.environ.get("PGUSER", "app"))
    pool = await asyncpg.create_pool(**kw, min_size=1, max_size=int(os.environ.get("POOL_MAX", "4")), reset=_no_reset)
    pool_old = await asyncpg.create_pool(**kw, min_size=1, max_size=int(os.environ.get("POOL_OLD_MAX", "4")))
    async with pool.acquire() as c:
        await c.execute(
            "CREATE TABLE IF NOT EXISTS items (id bigserial PRIMARY KEY, name text NOT NULL, "
            "price numeric(12,2) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())"
        )
    _con = await asyncpg.connect(**kw)
    yield
    await _con.close()
    await pool.close()
    await pool_old.close()


class Prefix:
    """root_path from X-Forwarded-Prefix (the DO always sets it: /vm/<id>/http), so /docs finds openapi.json and the
    OpenAPI servers URL point under the Worker's prefix. Only a plain path is taken."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            for k, v in scope["headers"]:
                if k == b"x-forwarded-prefix":
                    p = v.decode("latin-1")
                    if p.startswith("/") and all(c.isalnum() or c in "/-_" for c in p) and len(p) <= 128:
                        scope = dict(scope, root_path=p.rstrip("/"))
                    break
        await self.app(scope, receive, send)


api = FastAPI(lifespan=lifespan, title="FastAPI + Postgres in unkernel", description="A FastAPI app and Postgres 17 inside a WebAssembly Linux kernel in a Cloudflare Durable Object.")


class ItemIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    price: float = Field(default=0, ge=0, le=1_000_000_000)


@api.get("/", response_class=HTMLResponse, include_in_schema=False)
async def index(request: Request):
    b = request.scope.get("root_path", "")
    links = [("docs", "Swagger UI"), ("health", "GET /health"), ("items?limit=10", "GET /items?limit=10"), ("items/1", "GET /items/1"), ("openapi.json", "OpenAPI")]
    li = "".join(f'<li><a href="{b}/{h}">{t}</a></li>' for h, t in links)
    return f"<!doctype html><meta charset=utf-8><title>FastAPI in unkernel</title><h1>FastAPI + Postgres in unkernel</h1><p>Python, uvicorn and Postgres running in a WebAssembly Linux kernel inside a Cloudflare Durable Object.</p><ul>{li}</ul><p>POST {b}/items with JSON <code>{{\"name\": \"...\", \"price\": 1.5}}</code> (max 4 KiB).</p>"


def row(r: asyncpg.Record) -> dict:
    return {"id": r["id"], "name": r["name"], "price": float(r["price"]), "created_at": r["created_at"].isoformat()}


@api.get("/health")
@handler("health")
async def health():
    return out({"ok": True})


@api.get("/items/{item_id}")
@handler("get_item")
async def get_item(item_id: int):
    r = await q("fetchrow", "SELECT id, name, price, created_at FROM items WHERE id = $1", item_id)
    if r is None:
        raise HTTPException(404, "no such item")
    return out(row(r))


@api.get("/items")
@handler("list_items")
async def list_items(limit: int = 10):
    rs = await q("fetch", "SELECT id, name, price, created_at FROM items ORDER BY id DESC LIMIT $1", max(1, min(limit, 100)))
    return out([row(r) for r in rs])


@api.post("/items", status_code=201)
@handler("create_item")
async def create_item(item: ItemIn):
    r = await q("fetchrow", "INSERT INTO items (name, price) VALUES ($1, $2) RETURNING id, name, price, created_at", item.name, item.price)
    return out(row(r), 201)


@api.get("/_sys", include_in_schema=False)
async def sys_stats():
    """Guest memory: /proc/meminfo, swap, and RSS/swap of every process (for the PoC's tables)."""
    mem = {}
    for line in open("/proc/meminfo"):
        k, v = line.split(":", 1)
        if k in ("MemTotal", "MemFree", "MemAvailable", "Cached", "SwapTotal", "SwapFree", "Shmem", "Zswap", "Zswapped", "AnonHugePages"):
            mem[k] = int(v.split()[0])
    procs = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            st = dict(l.split(":", 1) for l in open(f"/proc/{pid}/status") if ":" in l)
            rss = int(st.get("VmRSS", "0 kB").split()[0])
            if rss:
                procs.append({"pid": int(pid), "name": st["Name"].strip(), "rssKiB": rss, "swapKiB": int(st.get("VmSwap", "0 kB").split()[0])})
        except (OSError, ValueError, KeyError):
            pass
    procs.sort(key=lambda p: -p["rssKiB"])
    return {"meminfo": mem, "procs": procs, "swaps": open("/proc/swaps").read(), "vmstat": {l.split()[0]: int(l.split()[1]) for l in open("/proc/vmstat") if l.split()[0] in ("pswpin", "pswpout", "pgfault", "pgmajfault", "thp_fault_alloc", "thp_fault_fallback", "nr_anon_transparent_hugepages")}}


# Fast path: the three hot routes straight from ASGI, without FastAPI's middleware stack, routing, dependency
# solving and response building (about 3-5 ms of the request locally). Only the success path: anything else (a bad
# id, a missing item, an invalid body, another content type, a query string) goes to FastAPI, so errors, validation
# messages and docs stay exactly FastAPI's. POST bodies are validated by the same pydantic model.
_JSON = [(b"content-type", b"application/json")]
_HEALTH = orjson.dumps({"ok": True}) if orjson else b'{"ok":true}'


class Fast:
    def __init__(self, app):
        self.app = app

    async def _send(self, send, status, body):
        await send({"type": "http.response.start", "status": status, "headers": [*_JSON, (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or _old.get() or _arm.get() == b"nofast" or orjson is None or scope["query_string"]:
            return await self.app(scope, receive, send)
        m, path = scope["method"], scope["path"]
        if m == "GET" and path == "/health":
            return await self._timed(scope, send, "health", lambda: _HEALTH, 200)
        if m == "GET" and path.startswith("/items/"):
            sid = path[7:]
            if sid.isascii() and sid.isdigit() and len(sid) <= 18:
                r = await q("fetchrow", "SELECT id, name, price, created_at FROM items WHERE id = $1", int(sid))
                if r is not None:
                    return await self._send(send, 200, orjson.dumps(row(r)))
            return await self.app(scope, receive, send)
        if m == "POST" and path == "/items":
            ct = next((v for k, v in scope["headers"] if k == b"content-type"), None)
            if ct == b"application/json":
                chunks, more = [], True
                while more:
                    msg = await receive()
                    if msg["type"] != "http.request":
                        return await self.app(scope, _replay([], msg), send)
                    chunks.append(msg.get("body", b""))
                    more = msg.get("more_body", False)
                body = b"".join(chunks)
                try:
                    item = ItemIn.model_validate_json(body)
                except Exception:
                    return await self.app(scope, _replay(chunks, None), send)
                r = await q("fetchrow", "INSERT INTO items (name, price) VALUES ($1, $2) RETURNING id, name, price, created_at", item.name, item.price)
                return await self._send(send, 201, orjson.dumps(row(r)))
        return await self.app(scope, receive, send)

    async def _timed(self, scope, send, name, fn, status):
        spans = _spans.get()
        t = _now() if spans is not None else 0
        body = fn()
        if spans is not None:
            spans.append(["handler " + name, t, _now(), {}])
        await self._send(send, status, body)


def _replay(chunks, last):
    """A receive that hands FastAPI the body Fast already read, then the original stream's next message."""
    msgs = [{"type": "http.request", "body": b"".join(chunks), "more_body": False}] if last is None else [last]

    async def receive():
        if msgs:
            return msgs.pop(0)
        await asyncio.Event().wait()  # like a client that sent everything: wait for disconnect
    return receive


app = Prefix(Traced(Fast(api)))
