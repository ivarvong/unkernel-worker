#!/usr/bin/env python3
# gen-work.py > work.sql: 1,000 + 50,000 INSERTs in one transaction, 2 indexes, 3 JOIN/GROUP BY queries, UPDATE, DELETE, integrity_check
L=["CREATE TABLE cust(id INTEGER PRIMARY KEY, name TEXT NOT NULL, region INTEGER NOT NULL);",
   "CREATE TABLE orders(id INTEGER PRIMARY KEY, cust INTEGER NOT NULL, amount INTEGER NOT NULL, day INTEGER NOT NULL, note TEXT);",
   "BEGIN;"]
for i in range(1,1001): L.append(f"INSERT INTO cust VALUES({i},'cust{i:04d}',{i*31%17});")
for i in range(1,50001):
    L.append(f"INSERT INTO orders VALUES({i},{i*7919%1000+1},{i*104729%10007},{i%365},'n{(i*2654435761)%4294967296:08x}');")
L+=["COMMIT;",
"CREATE INDEX o_cust ON orders(cust);",
"CREATE INDEX o_day_amt ON orders(day, amount);",
"SELECT c.region, count(*), sum(o.amount), printf('%.4f', avg(o.amount)), min(o.note), max(o.note) FROM orders o JOIN cust c ON c.id = o.cust GROUP BY c.region ORDER BY c.region;",
"SELECT o.day, count(*), sum(o.amount) FROM orders o JOIN cust c ON c.id = o.cust WHERE c.region IN (3, 5, 7) GROUP BY o.day ORDER BY 3 DESC, 1 LIMIT 10;",
"SELECT c.name, count(*) AS n, sum(o.amount) AS s FROM cust c JOIN orders o ON o.cust = c.id GROUP BY c.id HAVING n >= 50 ORDER BY s DESC, c.id LIMIT 10;",
"UPDATE orders SET amount = amount + 1 WHERE day % 7 = 0;",
"DELETE FROM orders WHERE amount > 9990;",
"SELECT count(*), sum(amount), total(day) FROM orders;",
"PRAGMA integrity_check;"]
print("\n".join(L))
