#!/bin/sh
# Install nginx + php-fpm + MariaDB + WordPress on the persistent /data disk.
# Local unkernel guest only. WordPress uses MariaDB at 127.0.0.1:3306 (TCP, not a
# unix socket) so kotel SOCK records carry the MySQL port.
set -eu
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
log "setup start: $(uname -a)"
log "mem: $(awk '/MemTotal|MemFree|SwapTotal|SwapFree/ {print}' /proc/meminfo | tr '\n' ' ')"

# PHP/MariaDB/nginx live in the community repo, which the base image does not enable.
. /etc/os-release
rel=v${VERSION_ID%.*}
if ! grep -q '/community' /etc/apk/repositories; then
  echo "https://dl-cdn.alpinelinux.org/alpine/${rel}/community" >> /etc/apk/repositories
  log "enabled ${rel}/community"
fi
apk update
PHP=
for v in php83 php84 php85 php82 php81 php; do
  if apk search -q -x "$v-fpm" 2>/dev/null | grep -qx "$v-fpm"; then
    PHP=$v
    break
  fi
done
PHP=${PHP:-php83}
log "php package prefix: $PHP"
apk add --no-cache \
  nginx curl tar bash coreutils wget \
  mariadb mariadb-client \
  "$PHP" "$PHP-fpm" "$PHP-mysqli" "$PHP-mysqlnd" "$PHP-session" "$PHP-mbstring" \
  "$PHP-curl" "$PHP-gd" "$PHP-xml" "$PHP-simplexml" "$PHP-xmlwriter" "$PHP-xmlreader" \
  "$PHP-tokenizer" "$PHP-ctype" "$PHP-opcache" "$PHP-phar" "$PHP-openssl" "$PHP-dom" \
  "$PHP-fileinfo" "$PHP-iconv" "$PHP-zip" "$PHP-json" || \
apk add --no-cache nginx curl tar bash coreutils wget mariadb mariadb-client \
  "$PHP" "$PHP-fpm" "$PHP-mysqli" "$PHP-session" "$PHP-mbstring" "$PHP-curl" \
  "$PHP-phar" "$PHP-openssl" "$PHP-opcache"

if [ -x /usr/bin/php ]; then :; elif [ -x /usr/bin/php84 ]; then ln -sf /usr/bin/php84 /usr/bin/php
elif [ -x /usr/bin/php83 ]; then ln -sf /usr/bin/php83 /usr/bin/php
else ln -sf "$(ls /usr/bin/php* | head -1)" /usr/bin/php
fi
FPM=$(command -v php-fpm || command -v php-fpm84 || command -v php-fpm83 || ls /usr/sbin/php-fpm* 2>/dev/null | head -1)
log "php=$(php -v | head -1) fpm=$FPM"

mkdir -p /data/mysql /data/www /data/web /data/log /run/mysqld /run/php /run/nginx
chown mysql:mysql /data/mysql /run/mysqld 2>/dev/null || chown mysql:mysql /data/mysql
if [ ! -d /data/mysql/mysql ]; then
  log "mariadb-install-db"
  if command -v mariadb-install-db >/dev/null; then
    mariadb-install-db --user=mysql --datadir=/data/mysql --skip-test-db
  else
    mysql_install_db --user=mysql --datadir=/data/mysql
  fi
fi

cat > /data/web/my.cnf << 'CNF'
[mysqld]
datadir=/data/mysql
bind-address=127.0.0.1
port=3306
socket=/run/mysqld/mysqld.sock
pid-file=/run/mysqld/mysqld.pid
skip-networking=0
innodb_buffer_pool_size=16M
innodb_log_file_size=4M
innodb_flush_log_at_trx_commit=0
key_buffer_size=1M
max_connections=8
table_open_cache=32
performance_schema=OFF
max_allowed_packet=16M
CNF

start_mysql() {
  if mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1; then return 0; fi
  mysqld --defaults-file=/data/web/my.cnf --user=mysql >>/data/log/mysql.log 2>&1 &
  i=0
  while [ "$i" -lt 600 ]; do
    mysqladmin --socket=/run/mysqld/mysqld.sock ping >/dev/null 2>&1 && return 0
    i=$((i + 1)); sleep 0.2
  done
  log "mysql failed to start; tail:"
  tail -40 /data/log/mysql.log || true
  return 1
}
start_mysql
log "mysql up"

mysql --socket=/run/mysqld/mysqld.sock -u root << 'SQL'
CREATE DATABASE IF NOT EXISTS wordpress;
CREATE USER IF NOT EXISTS 'wp'@'127.0.0.1' IDENTIFIED BY 'wp';
GRANT ALL PRIVILEGES ON wordpress.* TO 'wp'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL
log "database ready"

if [ ! -f /data/www/wp-load.php ]; then
  log "download wordpress.org/latest.tar.gz (into /data, not /tmp tmpfs)"
  curl -fsSL --retry 3 -o /data/wordpress.tar.gz https://wordpress.org/latest.tar.gz
  mkdir -p /data/www
  tar -xzf /data/wordpress.tar.gz -C /data
  mv /data/wordpress/* /data/www/
  rmdir /data/wordpress 2>/dev/null || true
  rm -f /data/wordpress.tar.gz
fi
if [ ! -x /data/web/wp ]; then
  log "download wp-cli"
  curl -fsSL --retry 3 -o /data/web/wp https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar
  chmod +x /data/web/wp
fi
WP="php /data/web/wp --path=/data/www --allow-root"
if [ ! -f /data/www/wp-config.php ]; then
  $WP core config --dbname=wordpress --dbuser=wp --dbpass=wp --dbhost=127.0.0.1 --skip-check --extra-php << 'PHP'
define('WP_DEBUG', false);
define('DISABLE_WP_CRON', true);
define('CONCATENATE_SCRIPTS', false);
PHP
fi
if ! $WP core is-installed; then
  log "wp core install"
  $WP core install --url='http://127.0.0.1/' --title='Kotel' --admin_user=admin --admin_password=admin --admin_email=admin@example.invalid --skip-email
fi
POST_ID=$($WP post list --post_type=post --name=kotel-post --field=ID)
POST_ID=$(echo "$POST_ID" | tr -d '[:space:]')
if [ -z "$POST_ID" ]; then
  POST_ID=$($WP post create --post_title='Kotel Post' --post_name=kotel-post --post_status=publish --post_content='A single post used to trace WordPress SQL via kwtel (kotel).' --porcelain)
  POST_ID=$(echo "$POST_ID" | tr -d '[:space:]')
fi
echo "$POST_ID" > /data/web/post-id
echo "/?p=$POST_ID" > /data/web/post-path
log "post id=$POST_ID path=/?p=$POST_ID"
$WP rewrite structure '' --hard || true

FPMCONF=$(ls /etc/php*/php-fpm.d/www.conf 2>/dev/null | head -1 || true)
if [ -n "${FPMCONF:-}" ]; then
  sed -i \
    -e 's|^;*listen *=.*|listen = /run/php/php-fpm.sock|' \
    -e 's|^;*listen.owner *=.*|listen.owner = nginx|' \
    -e 's|^;*listen.group *=.*|listen.group = nginx|' \
    -e 's|^;*pm *=.*|pm = static|' \
    -e 's|^;*pm.max_children *=.*|pm.max_children = 2|' \
    "$FPMCONF"
fi
for ini in /etc/php*/conf.d/*opcache*.ini /etc/php*/php.ini; do
  [ -f "$ini" ] || continue
  grep -q 'opcache.enable=' "$ini" 2>/dev/null || printf '\nopcache.enable=1\nopcache.memory_consumption=32\nopcache.validate_timestamps=0\n' >> "$ini"
done

cat > /etc/nginx/http.d/default.conf << 'NGX'
server {
    listen 80 default_server;
    server_name _;
    root /data/www;
    index index.php;
    client_max_body_size 8m;
    location / {
        try_files $uri $uri/ /index.php?$args;
    }
    location ~ \.php$ {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_pass unix:/run/php/php-fpm.sock;
    }
}
NGX

# start.sh / stop.sh are installed by the host runner alongside this script.
# If they were also copied into /tmp, use those; otherwise write defaults.
if [ -f /tmp/guest-start.sh ]; then cp /tmp/guest-start.sh /data/web/start.sh
else
  cat > /data/web/start.sh << 'START'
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
  [ -n "$FPM" ] && "$FPM"
fi
nginx 2>/dev/null || nginx -s reload || true
i=0
while [ "$i" -lt 200 ]; do
  wget -q -O /dev/null http://127.0.0.1/ 2>/dev/null && break
  i=$((i + 1)); sleep 0.1
done
echo "start.sh ready post=$(cat /data/web/post-path 2>/dev/null || echo unknown)"
START
fi
if [ -f /tmp/guest-stop.sh ]; then cp /tmp/guest-stop.sh /data/web/stop.sh
else
  cat > /data/web/stop.sh << 'STOP'
#!/bin/sh
nginx -s quit 2>/dev/null || true
for p in /run/php/php-fpm.pid /run/php-fpm.pid; do
  [ -f "$p" ] && kill "$(cat "$p")" 2>/dev/null || true
done
mysqladmin --socket=/run/mysqld/mysqld.sock shutdown 2>/dev/null || true
sleep 0.2
sync
STOP
fi
chmod +x /data/web/start.sh /data/web/stop.sh
log "setup done post=$(cat /data/web/post-path) php=$(php -v | head -1)"
sync
