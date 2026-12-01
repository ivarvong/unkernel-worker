#!/bin/sh
# One-time setup of the FastAPI + Postgres guest, on the persistent data disk: packages (in the overlay root,
# whose upper layer is on /data), PGDATA /data/pg, app code /data/app, start.sh /data/web/start.sh.
# Expects /data/app/{app.py,start.sh,stop.sh,pg.conf} already written. Idempotent.
set -e
t0=$(cut -d' ' -f1 /proc/uptime)
grep -q community /etc/apk/repositories || echo https://dl-cdn.alpinelinux.org/alpine/v3.24/community | sudo tee -a /etc/apk/repositories >/dev/null
sudo apk update -q
sudo apk add -q postgresql18 python3 py3-fastapi uvicorn py3-asyncpg py3-uvloop py3-httptools py3-orjson
t1=$(cut -d' ' -f1 /proc/uptime); echo "apk_s=$(echo "$t1 - $t0" | bc 2>/dev/null || echo "$t0..$t1")"
sudo mkdir -p /run/postgresql && sudo chown postgres:postgres /run/postgresql
if [ ! -f /data/pg/PG_VERSION ]; then
  sudo mkdir -p /data/pg && sudo chown postgres:postgres /data/pg && sudo chmod 700 /data/pg
  sudo su postgres -s /bin/sh -c "initdb -D /data/pg -U postgres --auth=trust -E UTF8 --locale=C -c shared_buffers=12MB -c max_connections=12 -c dynamic_shared_memory_type=mmap" >/data/app/initdb.log 2>&1 || { tail -30 /data/app/initdb.log; exit 1; }
  cat /data/app/pg.conf | sudo tee -a /data/pg/postgresql.conf >/dev/null
fi
t2=$(cut -d' ' -f1 /proc/uptime); echo "initdb_done=$t2"
sudo mkdir -p /data/web && sudo cp /data/app/start.sh /data/web/start.sh && sudo cp /data/app/stop.sh /data/web/stop.sh && sudo chmod 755 /data/web/start.sh /data/web/stop.sh
sudo su postgres -s /bin/sh -c "pg_ctl -D /data/pg -l /data/pg/server.log -w -t 600 start" >/dev/null
sudo su postgres -s /bin/sh -c "psql -h /run/postgresql -qAt -c \"select 1 from pg_roles where rolname='app'\" | grep -q 1 || psql -h /run/postgresql -q -c 'create role app login' -c 'create database app owner app'"
sudo su postgres -s /bin/sh -c "pg_ctl -D /data/pg -m fast -w stop" >/dev/null
t3=$(cut -d' ' -f1 /proc/uptime); echo "pg_ready=$t3"
python3 -c "import fastapi, uvicorn, asyncpg, uvloop, httptools, sys; print('py', sys.version.split()[0], 'fastapi', fastapi.__version__, 'uvicorn', uvicorn.__version__, 'asyncpg', asyncpg.__version__)"
postgres --version
t4=$(cut -d' ' -f1 /proc/uptime); echo "imports_done=$t4 start=$t0"
echo provision_ok
