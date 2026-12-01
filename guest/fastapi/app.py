# SPDX-License-Identifier: MIT
# A tiny FastAPI + asyncpg app for the unkernel FastAPI PoC (docs/fastapi/README.md).
# Postgres is reached over its Unix socket; PGHOST/PGDATABASE/PGUSER come from start.sh.
import os
from contextlib import asynccontextmanager

import asyncpg
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

pool: asyncpg.Pool | None = None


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


app = FastAPI(lifespan=lifespan)


class ItemIn(BaseModel):
    name: str
    price: float = 0


def row(r: asyncpg.Record) -> dict:
    return {"id": r["id"], "name": r["name"], "price": float(r["price"]), "created_at": r["created_at"].isoformat()}


@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/items/{item_id}")
async def get_item(item_id: int):
    r = await pool.fetchrow("SELECT id, name, price, created_at FROM items WHERE id = $1", item_id)
    if r is None:
        raise HTTPException(404, "no such item")
    return row(r)


@app.get("/items")
async def list_items(limit: int = 10):
    rs = await pool.fetch("SELECT id, name, price, created_at FROM items ORDER BY id DESC LIMIT $1", max(1, min(limit, 100)))
    return [row(r) for r in rs]


@app.post("/items", status_code=201)
async def create_item(item: ItemIn):
    r = await pool.fetchrow("INSERT INTO items (name, price) VALUES ($1, $2) RETURNING id, name, price, created_at", item.name, item.price)
    return row(r)


@app.get("/_sys")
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
