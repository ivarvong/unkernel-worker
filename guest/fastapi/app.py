# SPDX-License-Identifier: MIT
# A tiny FastAPI + asyncpg app for the unkernel FastAPI PoC (docs/fastapi/README.md).
# Postgres is reached over its Unix socket; PGHOST/PGDATABASE/PGUSER come from start.sh.
#
# Shape: the domain (four operations, their SQL and their JSON) is written once, in the "Domain" section. Two thin
# adapters call it: FastAPI (validation errors, 404s, /docs, OpenAPI) and Fast, an ASGI front that answers the
# success path of the hot routes without FastAPI's routing, dependency solving and response building. Fast's
# routes are a declared table (FAST_ROUTES); anything it does not match exactly, or cannot answer (a bad id, a
# missing item, an invalid body, another content type, a query string), goes to FastAPI unchanged. Measured in prod
# on the Worker's clock at c=8 (t104u): Fast is +36-54% req/s over FastAPI alone, so it stays.
import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import Awaitable, Callable, NamedTuple

import asyncpg
import orjson
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel, Field

# ---- Tracing (docs/fastapi/otel/README.md) -------------------------------------------------------------------------
# A request with a W3C traceparent gets its spans back in the x-uk-spans response header, [name, start ns, end ns,
# attrs] on CLOCK_MONOTONIC; the host joins them to the trace. No OpenTelemetry SDK: at interpreted-aarch64 speed it
# would cost more than the request. Untraced requests pay one header scan.
_spans: ContextVar[list | None] = ContextVar("uk_spans", default=None)
_now = time.monotonic_ns


def _span(name: str, t0: int, attrs: dict | None = None) -> None:
    spans = _spans.get()
    if spans is not None:
        spans.append([name, t0, _now(), attrs or {}])


class Traced:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        tp = next((v for k, v in scope["headers"] if k == b"traceparent"), None)
        if tp is None:
            return await self.app(scope, receive, send)
        t0 = _now()
        spans: list = []
        tok = _spans.set(spans)

        async def send_traced(msg):
            if msg["type"] == "http.response.start":
                spans.append(["asgi " + scope["method"] + " " + scope["path"], t0, _now(), {"http.status_code": msg["status"]}])
                hdr = json.dumps({"tp": tp.decode(), "pid": os.getpid(), "spans": spans}, separators=(",", ":")).encode()
                msg = {**msg, "headers": [*msg.get("headers", []), (b"x-uk-spans", hdr)]}
            await send(msg)

        try:
            await self.app(scope, receive, send_traced)
        finally:
            _spans.reset(tok)


# ---- Postgres: one persistent connection ---------------------------------------------------------------------------
# Every request is one statement; the guest has one CPU. One connection with a lock (no pool acquire/release, no
# reset query per release) is the fastest measured shape. A dropped connection is reopened once.
_con: asyncpg.Connection | None = None
_con_lock = asyncio.Lock()
_pgkw = {
    "host": os.environ.get("PGHOST", "/run/postgresql"),
    "database": os.environ.get("PGDATABASE", "app"),
    "user": os.environ.get("PGUSER", "app"),
}
_RECONNECT = (asyncpg.exceptions.ConnectionDoesNotExistError, asyncpg.exceptions.InterfaceError, ConnectionError)


async def q(kind: str, sql: str, *args):
    """fetch / fetchrow on the persistent connection, with a pg span when traced."""
    global _con
    t0 = _now()
    async with _con_lock:
        for attempt in (0, 1):
            try:
                if _con is None or _con.is_closed():
                    _con = await asyncpg.connect(**_pgkw)
                r = await (_con.fetch if kind == "fetch" else _con.fetchrow)(sql, *args)
                break
            except _RECONNECT:
                if attempt:
                    raise
                _con = None
    _span("pg " + sql.split(None, 1)[0].upper(), t0, {"db.system": "postgresql", "db.statement": sql})
    return r


@asynccontextmanager
async def lifespan(_: FastAPI):
    global _con
    _con = await asyncpg.connect(**_pgkw)
    await _con.execute(
        "CREATE TABLE IF NOT EXISTS items (id bigserial PRIMARY KEY, name text NOT NULL, "
        "price numeric(12,2) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())"
    )
    yield
    await _con.close()


# ---- Domain: written once, returns JSON bytes ----------------------------------------------------------------------
class ItemIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    price: float = Field(default=0, ge=0, le=1_000_000_000)


_COLS = "id, name, price, created_at"
LIST_MAX = 100
HEALTH = orjson.dumps({"ok": True})


def _row(r: asyncpg.Record) -> dict:
    return {"id": r["id"], "name": r["name"], "price": float(r["price"]), "created_at": r["created_at"].isoformat()}


async def item_get(item_id: int) -> bytes | None:
    r = await q("fetchrow", f"SELECT {_COLS} FROM items WHERE id = $1", item_id)
    return None if r is None else orjson.dumps(_row(r))


async def items_list(limit: int) -> bytes:
    rs = await q("fetch", f"SELECT {_COLS} FROM items ORDER BY id DESC LIMIT $1", max(1, min(limit, LIST_MAX)))
    return orjson.dumps([_row(r) for r in rs])


async def item_create(item: ItemIn) -> bytes:
    r = await q("fetchrow", f"INSERT INTO items (name, price) VALUES ($1, $2) RETURNING {_COLS}", item.name, item.price)
    return orjson.dumps(_row(r))


# ---- Adapter 1: FastAPI (errors, validation, docs) -----------------------------------------------------------------
api = FastAPI(lifespan=lifespan, title="FastAPI + Postgres in unkernel", description="A FastAPI app and Postgres 17 inside a WebAssembly Linux kernel in a Cloudflare Durable Object.")


def _json(body: bytes, status: int = 200) -> Response:
    return Response(body, status_code=status, media_type="application/json")


def handler(name: str):
    """A span over the endpoint function itself (FastAPI's parsing and serialization fall outside it)."""
    def wrap(fn):
        import functools

        @functools.wraps(fn)
        async def inner(*a, **k):
            t0 = _now()
            try:
                return await fn(*a, **k)
            finally:
                _span("handler " + name, t0)
        return inner
    return wrap


@api.get("/", response_class=HTMLResponse, include_in_schema=False)
async def index(request: Request):
    b = request.scope.get("root_path", "")
    links = [("docs", "Swagger UI"), ("health", "GET /health"), ("items?limit=10", "GET /items?limit=10"), ("items/1", "GET /items/1"), ("openapi.json", "OpenAPI")]
    li = "".join(f'<li><a href="{b}/{h}">{t}</a></li>' for h, t in links)
    return f"<!doctype html><meta charset=utf-8><title>FastAPI in unkernel</title><h1>FastAPI + Postgres in unkernel</h1><p>Python, uvicorn and Postgres running in a WebAssembly Linux kernel inside a Cloudflare Durable Object.</p><ul>{li}</ul><p>POST {b}/items with JSON <code>{{\"name\": \"...\", \"price\": 1.5}}</code> (max 4 KiB).</p>"


@api.get("/health")
@handler("health")
async def health():
    return _json(HEALTH)


@api.get("/items/{item_id}")
@handler("get_item")
async def get_item(item_id: int):
    body = await item_get(item_id)
    if body is None:
        raise HTTPException(404, "no such item")
    return _json(body)


@api.get("/items")
@handler("list_items")
async def list_items(limit: int = 10):
    return _json(await items_list(limit))


@api.post("/items", status_code=201)
@handler("create_item")
async def create_item(item: ItemIn):
    return _json(await item_create(item), 201)


@api.get("/_sys", include_in_schema=False)
async def sys_stats():
    """Guest memory: /proc/meminfo, swap, and RSS/swap of every process (docs/fastapi/README.md "Guest memory")."""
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
            st = dict(ln.split(":", 1) for ln in open(f"/proc/{pid}/status") if ":" in ln)
            rss = int(st.get("VmRSS", "0 kB").split()[0])
            if rss:
                procs.append({"pid": int(pid), "name": st["Name"].strip(), "rssKiB": rss, "swapKiB": int(st.get("VmSwap", "0 kB").split()[0])})
        except (OSError, ValueError, KeyError):
            pass
    procs.sort(key=lambda p: -p["rssKiB"])
    vm_keys = ("pswpin", "pswpout", "pgfault", "pgmajfault", "thp_fault_alloc", "thp_fault_fallback", "nr_anon_transparent_hugepages")
    return {"meminfo": mem, "procs": procs, "swaps": open("/proc/swaps").read(), "vmstat": {ln.split()[0]: int(ln.split()[1]) for ln in open("/proc/vmstat") if ln.split()[0] in vm_keys}}


# ---- Adapter 2: Fast, the ASGI success path of the hot routes ------------------------------------------------------
# A route answers (status, body) or None for "not mine after all; let FastAPI answer" (FastAPI then produces the 404
# or 422 exactly as it would have). `arg` is the path parameter, if the route has one.
Answer = tuple[int, bytes] | None


class FastRoute(NamedTuple):
    method: str
    path: str  # exact path, or a prefix ending in "/" whose remainder is a decimal id
    name: str
    run: Callable[["FastReq"], Awaitable[Answer]]


class FastReq(NamedTuple):
    arg: int | None
    body: bytes | None  # the read JSON body (POST), else None


async def _fast_health(_: FastReq) -> Answer:
    return 200, HEALTH


async def _fast_get(r: FastReq) -> Answer:
    body = await item_get(r.arg)  # type: ignore[arg-type]
    return None if body is None else (200, body)


async def _fast_create(r: FastReq) -> Answer:
    try:
        item = ItemIn.model_validate_json(r.body or b"")
    except ValueError:
        return None
    return 201, await item_create(item)


FAST_ROUTES = (
    FastRoute("GET", "/health", "health", _fast_health),
    FastRoute("GET", "/items/", "get_item", _fast_get),
    FastRoute("POST", "/items", "create_item", _fast_create),
)
_EXACT = {(r.method, r.path): r for r in FAST_ROUTES if not r.path.endswith("/")}
_PREFIX = [r for r in FAST_ROUTES if r.path.endswith("/")]
_JSON_CT = b"application/json"


def _match(method: str, path: str) -> tuple[FastRoute, int | None] | None:
    r = _EXACT.get((method, path))
    if r is not None:
        return r, None
    for r in _PREFIX:
        if r.method == method and path.startswith(r.path):
            sid = path[len(r.path):]
            if sid.isascii() and sid.isdigit() and len(sid) <= 18:
                return r, int(sid)
    return None


class Fast:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        hit = None if scope["type"] != "http" or scope["query_string"] else _match(scope["method"], scope["path"])
        if hit is None:
            return await self.app(scope, receive, send)
        route, arg = hit
        body = None
        if route.method == "POST":
            if next((v for k, v in scope["headers"] if k == b"content-type"), None) != _JSON_CT:
                return await self.app(scope, receive, send)
            chunks, more = [], True
            while more:
                msg = await receive()
                if msg["type"] != "http.request":  # the client went away: FastAPI sees the same message
                    return await self.app(scope, _replay(None, msg), send)
                chunks.append(msg.get("body", b""))
                more = msg.get("more_body", False)
            body = b"".join(chunks)
        t0 = _now()
        ans = await route.run(FastReq(arg, body))
        if ans is None:
            return await self.app(scope, receive if body is None else _replay(body, None), send)
        _span("handler " + route.name, t0)
        status, out = ans
        await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", _JSON_CT), (b"content-length", str(len(out)).encode())]})
        await send({"type": "http.response.body", "body": out})


def _replay(body: bytes | None, last: dict | None):
    """A receive that hands FastAPI the body Fast already read (or the message that ended the read)."""
    msgs = [last] if last is not None else [{"type": "http.request", "body": body or b"", "more_body": False}]

    async def receive():
        if msgs:
            return msgs.pop(0)
        await asyncio.Event().wait()  # like a client that sent everything: wait for disconnect
    return receive


# ---- root_path from the Worker's prefix ----------------------------------------------------------------------------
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


app = Prefix(Traced(Fast(api)))
