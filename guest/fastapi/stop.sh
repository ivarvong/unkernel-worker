#!/bin/sh
pkill -f "uvicorn app:app" 2>/dev/null
su postgres -s /bin/sh -c "pg_ctl -D /data/pg -m fast -w stop" 2>/dev/null
sync
