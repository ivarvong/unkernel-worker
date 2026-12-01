# SPDX-License-Identifier: MIT
# A tiny FastAPI + asyncpg app for the unkernel FastAPI PoC (docs/fastapi/README.md).
# Postgres is reached over its Unix socket; PGHOST/PGDATABASE/PGUSER come from start.sh.
import contextvars
import json
import os
import time
from contextlib import asynccontextmanager

import asyncpg
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

pool: asyncpg.Pool | None = None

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
        tp = next((v for k, v in scope["headers"] if k == b"traceparent"), None)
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
    fn = pool.fetch if kind == "fetch" else pool.fetchrow
    spans = _spans.get()
    if spans is None:
        return await fn(sql, *args)
    t = _now()
    r = await fn(sql, *args)
    spans.append(["pg " + sql.split(None, 1)[0].upper(), t, _now(), {"db.system": "postgresql", "db.statement": sql}])
    return r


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
    global pool
    pool = await asyncpg.create_pool(
        host=os.environ.get("PGHOST", "/run/postgresql"),
        database=os.environ.get("PGDATABASE", "app"),
        user=os.environ.get("PGUSER", "app"),
        min_size=1,
        max_size=int(os.environ.get("POOL_MAX", "4")),
    )
    async with pool.acquire() as c:
        await c.execute(
            "CREATE TABLE IF NOT EXISTS items (id bigserial PRIMARY KEY, name text NOT NULL, "
            "price numeric(12,2) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())"
        )
    yield
    await pool.close()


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


app = FastAPI(lifespan=lifespan, title="FastAPI + Postgres in unkernel", description="A FastAPI app and Postgres 17 inside a WebAssembly Linux kernel in a Cloudflare Durable Object.")
app.add_middleware(Traced)
app.add_middleware(Prefix)


class ItemIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    price: float = Field(default=0, ge=0, le=1_000_000_000)


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
async def index(request: Request):
    b = request.scope.get("root_path", "")
    links = [("docs", "Swagger UI"), ("health", "GET /health"), ("items?limit=10", "GET /items?limit=10"), ("items/1", "GET /items/1"), ("openapi.json", "OpenAPI")]
    li = "".join(f'<li><a href="{b}/{h}">{t}</a></li>' for h, t in links)
    return f"<!doctype html><meta charset=utf-8><title>FastAPI in unkernel</title><h1>FastAPI + Postgres in unkernel</h1><p>Python, uvicorn and Postgres running in a WebAssembly Linux kernel inside a Cloudflare Durable Object.</p><ul>{li}</ul><p>POST {b}/items with JSON <code>{{\"name\": \"...\", \"price\": 1.5}}</code> (max 4 KiB).</p>"


def row(r: asyncpg.Record) -> dict:
    return {"id": r["id"], "name": r["name"], "price": float(r["price"]), "created_at": r["created_at"].isoformat()}


@app.get("/health")
@handler("health")
async def health():
    return {"ok": True}


@app.get("/items/{item_id}")
@handler("get_item")
async def get_item(item_id: int):
    r = await q("fetchrow", "SELECT id, name, price, created_at FROM items WHERE id = $1", item_id)
    if r is None:
        raise HTTPException(404, "no such item")
    return row(r)


@app.get("/items")
@handler("list_items")
async def list_items(limit: int = 10):
    rs = await q("fetch", "SELECT id, name, price, created_at FROM items ORDER BY id DESC LIMIT $1", max(1, min(limit, 100)))
    return [row(r) for r in rs]


@app.post("/items", status_code=201)
@handler("create_item")
async def create_item(item: ItemIn):
    r = await q("fetchrow", "INSERT INTO items (name, price) VALUES ($1, $2) RETURNING id, name, price, created_at", item.name, item.price)
    return row(r)


@app.get("/_sys", include_in_schema=False)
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
