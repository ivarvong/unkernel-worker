# SPDX-License-Identifier: MIT
# Adapter tests for app.py, no Postgres: q() is replaced by an in-memory table. The point: Fast and FastAPI answer
# the same bytes for the success path, and everything Fast does not own falls through to FastAPI's errors.
# Run: python -m unittest guest/fastapi/test_app.py (needs fastapi, pydantic, orjson, asyncpg, httpx).
import asyncio
import datetime
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import app as A  # noqa: E402
import httpx  # noqa: E402

T = datetime.datetime(2026, 12, 1, 12, 0, tzinfo=datetime.timezone.utc)


class Rec(dict):
    pass


class FakeCon:
    """The asyncpg.Connection surface q() uses, over an in-memory table (so the real q() and its spans run)."""

    def __init__(self):
        self.rows = {1: Rec(id=1, name="one", price=1.5, created_at=T)}

    def is_closed(self):
        return False

    async def fetchrow(self, sql, *args):
        if sql.startswith("SELECT"):
            return self.rows.get(args[0])
        nid = max(self.rows) + 1
        self.rows[nid] = Rec(id=nid, name=args[0], price=args[1], created_at=T)
        return self.rows[nid]

    async def fetch(self, sql, *args):
        return [self.rows[k] for k in sorted(self.rows, reverse=True)][: args[0]]


def install_fake_db():
    A._con = FakeCon()


async def req(app, method, path, **kw):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        return await c.request(method, path, **kw)


def run(coro):
    return asyncio.run(coro)


class FastMatchesFastAPI(unittest.TestCase):
    def setUp(self):
        install_fake_db()

    def both(self, method, path, **kw):
        install_fake_db()
        slow = run(req(A.Prefix(A.Traced(A.api)), method, path, **kw))
        install_fake_db()
        fast = run(req(A.app, method, path, **kw))
        return slow, fast

    def test_health(self):
        slow, fast = self.both("GET", "/health")
        self.assertEqual((fast.status_code, fast.content), (slow.status_code, slow.content))
        self.assertEqual(fast.json(), {"ok": True})

    def test_get(self):
        slow, fast = self.both("GET", "/items/1")
        self.assertEqual((fast.status_code, fast.content), (slow.status_code, slow.content))
        self.assertEqual(fast.json()["name"], "one")

    def test_post(self):
        slow, fast = self.both("POST", "/items", json={"name": "x", "price": 2})
        self.assertEqual((fast.status_code, fast.content), (slow.status_code, slow.content))
        self.assertEqual(fast.status_code, 201)

    def test_falls_through_to_fastapi_errors(self):
        for method, path, kw, status in [
            ("GET", "/items/999", {}, 404),            # missing: FastAPI's 404 body
            ("GET", "/items/abc", {}, 422),            # not an id: FastAPI's validation error
            ("POST", "/items", {"json": {"name": ""}}, 422),  # invalid body, replayed to FastAPI
            ("POST", "/items", {"content": b"name=x", "headers": {"content-type": "application/x-www-form-urlencoded"}}, 422),
            ("GET", "/health?x=1", {}, 200),           # query string: FastAPI answers
            ("GET", "/items?limit=1", {}, 200),        # not a Fast route
        ]:
            slow, fast = self.both(method, path, **kw)
            self.assertEqual(fast.status_code, status, path)
            self.assertEqual((fast.status_code, fast.content), (slow.status_code, slow.content), path)

    def test_traced_spans(self):
        r = run(req(A.app, "GET", "/items/1", headers={"traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01"}))
        names = [s[0] for s in json.loads(r.headers["x-uk-spans"])["spans"]]
        self.assertEqual(names, ["pg SELECT", "handler get_item", "asgi GET /items/1"])

    def test_untraced_has_no_span_header(self):
        r = run(req(A.app, "GET", "/health"))
        self.assertNotIn("x-uk-spans", r.headers)


if __name__ == "__main__":
    unittest.main()
