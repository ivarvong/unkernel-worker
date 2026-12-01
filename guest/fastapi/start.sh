#!/bin/sh
# Start Postgres (PGDATA /data/pg) and uvicorn (/data/app, guest 127.0.0.1:80, or APP_PORT) if they are not up; idempotent,
# so it also runs after a RAM-snapshot resume (both are then already in memory and it returns at once).
LOG=/data/app/start.log
PORT=${APP_PORT:-80}
up() { wget -q -T 2 -O - http://127.0.0.1:$PORT/health 2>/dev/null | grep -q '"ok":true'; }
echo "start.sh begin uptime=$(cut -d' ' -f1 /proc/uptime)" >> $LOG
if up; then echo "already up" >> $LOG; echo start_ok; exit 0; fi
mkdir -p /run/postgresql && chown postgres:postgres /run/postgresql
if ! su postgres -s /bin/sh -c "pg_ctl -D /data/pg status" >/dev/null 2>&1; then
  su postgres -s /bin/sh -c "pg_ctl -D /data/pg -l /data/pg/server.log -w -t 600 start" >> $LOG 2>&1 || { tail -20 /data/pg/server.log >> $LOG; echo pg_fail; exit 1; }
fi
echo "pg up uptime=$(cut -d' ' -f1 /proc/uptime)" >> $LOG
# --timeout-keep-alive 600: above the host pool's idle limit (src/guest-http.ts POOL_IDLE_MS, 330 s), so the host,
# not uvicorn, decides when a keep-alive connection ends; the default 5 s made every request after 5 s idle reconnect.
if ! pgrep -f "uvicorn app:app" >/dev/null; then
  cd /data/app && PGHOST=/run/postgresql PGDATABASE=app PGUSER=app nohup python3 -m uvicorn app:app --host 127.0.0.1 --port $PORT \
    --loop uvloop --http httptools --no-access-log --log-level warning \
    --timeout-keep-alive 600 >> /data/app/uvicorn.log 2>&1 &
fi
i=0; while [ $i -lt 1200 ]; do up && break; i=$((i+1)); sleep 0.25; done
up || { tail -20 /data/app/uvicorn.log >> $LOG; echo app_fail; exit 1; }
echo "app up uptime=$(cut -d' ' -f1 /proc/uptime)" >> $LOG
echo start_ok
