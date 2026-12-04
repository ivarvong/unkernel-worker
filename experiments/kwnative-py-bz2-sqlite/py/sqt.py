# sqlite3 on kwlibc: 10,000-row transaction, index, JOIN + GROUP BY, window fn; prints a sha of every result row.
import sqlite3, hashlib, random, os, sys
p = os.path.join(sys.argv[1] if len(sys.argv) > 1 else ".", "t.db")
if os.path.exists(p): os.remove(p)
db = sqlite3.connect(p); r = random.Random(7); h = hashlib.sha256()
db.execute("CREATE TABLE cust(id INTEGER PRIMARY KEY, name TEXT, region TEXT)")
db.execute("CREATE TABLE ord(id INTEGER PRIMARY KEY, cust INTEGER REFERENCES cust(id), amt REAL, qty INTEGER, note TEXT)")
with db:
    db.executemany("INSERT INTO cust VALUES (?,?,?)", [(i, f"c{i:04d}", "NESW"[i % 4]) for i in range(1, 501)])
    db.executemany("INSERT INTO ord(cust, amt, qty, note) VALUES (?,?,?,?)",
                   [(r.randint(1, 500), round(r.uniform(1, 1000), 2), r.randint(1, 20), "n%x" % r.getrandbits(32)) for _ in range(10000)])
db.execute("CREATE INDEX ord_cust ON ord(cust)")
n = db.execute("SELECT count(*) FROM ord").fetchone()[0]
q = """SELECT c.region, count(*), sum(o.qty), round(sum(o.amt),2), round(avg(o.amt),4), max(o.note)
       FROM ord o JOIN cust c ON c.id = o.cust GROUP BY c.region ORDER BY c.region"""
rows = db.execute(q).fetchall()
top = db.execute("""SELECT c.name, round(sum(o.amt),2) s, rank() OVER (ORDER BY sum(o.amt) DESC)
       FROM ord o JOIN cust c ON c.id = o.cust GROUP BY c.id ORDER BY s DESC LIMIT 5""").fetchall()
plan = [x[3] for x in db.execute("EXPLAIN QUERY PLAN SELECT * FROM ord WHERE cust = 5")]
for x in rows + top: h.update(repr(x).encode())
h.update(repr(plan).encode()); db.close()
print("n", n, "rows", rows[0], "top", top[0], "plan", plan, "size", os.path.getsize(p)); os.remove(p)
print("sqlite", sqlite3.sqlite_version, "sha", h.hexdigest())
