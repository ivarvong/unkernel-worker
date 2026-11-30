#!/bin/sh
nginx -s quit 2>/dev/null || true
for p in /run/php/php-fpm.pid /run/php-fpm.pid; do
  [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null || true
done
mysqladmin --socket=/run/mysqld/mysqld.sock shutdown 2>/dev/null || true
sleep 0.2
sync
