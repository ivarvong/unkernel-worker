#!/bin/sh
set -e
mkdir -p /run/mysqld /run/php /run/nginx /data/log
chown mysql:mysql /run/mysqld 2>/dev/null || true
if ! mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1; then
  mysqld --defaults-file=/data/web/my.cnf --user=mysql >>/data/log/mysql.log 2>&1 &
  i=0
  while [ "$i" -lt 600 ]; do
    mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1 && break
    i=$((i + 1)); sleep 0.1
  done
fi
FPM=$(command -v php-fpm || command -v php-fpm84 || command -v php-fpm83 || true)
if ! [ -S /run/php/php-fpm.sock ]; then
  if [ -n "$FPM" ]; then "$FPM"; fi
fi
nginx 2>/dev/null || nginx -s reload || true
# Wait for nginx only (not a PHP render — that would run WordPress queries before kotel).
i=0
while [ "$i" -lt 200 ]; do
  wget -q -O /dev/null http://127.0.0.1/ 2>/dev/null && break
  i=$((i + 1)); sleep 0.1
done
echo "start.sh ready post=$(cat /data/web/post-path 2>/dev/null || echo unknown)"
