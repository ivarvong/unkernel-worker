#!/bin/sh
set -x
apk info -e php84-fpm nginx >/dev/null || apk add -q php84-fpm nginx
mkdir -p /run/t /srv/www
cat > /srv/www/index.php <<'P'
<?php
header("X-Test: yes");
echo "hello from ", php_sapi_name(), " ", PHP_VERSION, " pid=", getmypid(), "\n";
echo "uri=", $_SERVER["REQUEST_URI"], " method=", $_SERVER["REQUEST_METHOD"], " q=", json_encode($_GET), " post=", json_encode($_POST), "\n";
echo "script=", $_SERVER["SCRIPT_FILENAME"], " name=", $_SERVER["SCRIPT_NAME"], "\n";
echo strlen(file_get_contents("/etc/alpine-release")), "\n";
P
cat > /run/t/fpm.conf <<'P'
[global]
pid = /run/t/fpm.pid
error_log = /run/t/fpm.log
daemonize = yes
[www]
user = nginx
group = nginx
listen = /run/t/fpm.sock
listen.owner = nginx
listen.group = nginx
pm = static
pm.max_children = 2
P
cat > /run/t/nginx.conf <<'P'
worker_processes 1;
pid /run/t/nginx.pid;
error_log /run/t/nginx.err warn;
events { worker_connections 64; }
http {
  access_log off;
  server {
    listen 127.0.0.1:80; root /srv/www; index index.php;
    location ~ \.php$ { include /etc/nginx/fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; fastcgi_pass unix:/run/t/fpm.sock; }
  }
}
P
php-fpm84 -y /run/t/fpm.conf; echo "fpm exit=$?"
nginx -c /run/t/nginx.conf
i=0; while [ ! -S /run/t/fpm.sock ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
ls -la /run/t; ps -o pid,user,args | grep -E "php|nginx" | grep -v grep
wget -q -S -O - 'http://127.0.0.1/index.php?a=1&b=two' 2>&1
wget -q -O - --post-data 'x=1&y=hello' 'http://127.0.0.1/index.php' 2>&1
time wget -q -O /dev/null http://127.0.0.1/index.php
kill -QUIT $(cat /run/t/fpm.pid); sleep 0.5; ps | grep php-fpm | grep -v grep; ls /run/t
cat /run/t/nginx.err
