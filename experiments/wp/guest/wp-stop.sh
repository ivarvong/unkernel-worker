#!/bin/sh
# SPDX-License-Identifier: MIT
# wp-stop.sh: stop nginx, php-fpm and MariaDB cleanly (so the next boot needs no InnoDB crash
# recovery), then sync. Run as root, as the last step of every run that started wp-start.sh.
W=/data/wp; R=/run/wp
[ -f $R/nginx/nginx.pid ] && kill "$(cat $R/nginx/nginx.pid)" 2>/dev/null
[ -f $R/php/php-fpm.pid ] && kill -QUIT "$(cat $R/php/php-fpm.pid)" 2>/dev/null
mariadb-admin --defaults-file=$W/etc/my.cnf shutdown 2>/dev/null
i=0; while pidof mariadbd >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 600 ] && break; sleep 0.2; done
i=0; while pidof php-fpm84 nginx >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 100 ] && break; sleep 0.1; done
sync
echo "wp-stop: down"
