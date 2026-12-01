#!/bin/sh
# SPDX-License-Identifier: MIT
# wp-start.sh: write the service configs for this boot from the knobs below, then start
# MariaDB, php-fpm and nginx (127.0.0.1:80) on the WordPress install in /data/wp. Run as root.
# Every /run/ boots a fresh kernel, so this runs once per run; wp-stop.sh shuts down cleanly.
#
# Knobs (environment, defaults in brackets):
#   WP_BP=16M         innodb_buffer_pool_size
#   WP_FPM=2          php-fpm children (pm=static)
#   WP_OPCACHE=1      OPcache on (0: off)
#   WP_OPCACHE_MB=32  opcache.memory_consumption
#   WP_JIT=off        opcache.jit (off | tracing | function)
#   WP_JIT_MB=32      opcache.jit_buffer_size when the JIT is on
#   WP_PAGECACHE=0    1: nginx fastcgi_cache for anonymous GET/HEAD (no cookies), keyed on the URI,
#                     WP_PAGECACHE_TTL (60s) for 200/301/302, in tmpfs ($R/nginx/cache, at most 16 MiB);
#                     responses carry X-Cache: HIT|MISS|BYPASS|EXPIRED
#   WP_OBJCACHE=none  apcu: WordPress persistent object cache in APCu (needs php84-pecl-apcu; the
#                     drop-in object-cache-apcu.php next to this script), WP_APCU_MB (16) of shm
#   WP_FLUSH=1        innodb_flush_log_at_trx_commit (1 durable, 2 or 0 relaxed)
#   WP_SWAP=0         swapfile size on /data (e.g. 256M, 512M); 0: no swap
#   WP_ZSWAP=1        zswap in front of the swapfile (lz4, 20 % of RAM); only with WP_SWAP
set -eu
W=/data/wp
BP=${WP_BP:-16M}; FPM=${WP_FPM:-2}; OPC=${WP_OPCACHE:-1}; OPCMB=${WP_OPCACHE_MB:-32}; JIT=${WP_JIT:-off}
FLUSH=${WP_FLUSH:-1}; SWAP=${WP_SWAP:-0}; ZSWAP=${WP_ZSWAP:-1}
JITMB=${WP_JIT_MB:-32}; PC=${WP_PAGECACHE:-0}; PCTTL=${WP_PAGECACHE_TTL:-60s}; OC=${WP_OBJCACHE:-none}; APCUMB=${WP_APCU_MB:-16}
B=$(cd "$(dirname "$0")" && pwd)
R=/run/wp
mkdir -p $R/nginx $R/php /run/mysqld $W/etc $W/log
chown mysql:mysql /run/mysqld

# Swap (the swap agent's recipe: swapfile on the journaled /data ext4, zswap lz4 in front).
if [ "$SWAP" != 0 ]; then
	want=$(echo "$SWAP" | sed 's/[Mm]$//')
	have=0; [ -f $W/swapfile ] && have=$(( $(stat -c %s $W/swapfile) / 1048576 ))
	if [ "$have" != "$want" ]; then
		rm -f $W/swapfile
		fallocate -l ${want}M $W/swapfile && chmod 600 $W/swapfile && mkswap $W/swapfile >/dev/null
	fi
	swapon $W/swapfile
	if [ "$ZSWAP" = 1 ]; then
		echo 1 > /sys/module/zswap/parameters/enabled
		echo 20 > /sys/module/zswap/parameters/max_pool_percent
		echo lz4 > /sys/module/zswap/parameters/compressor 2>/dev/null || true
	fi
fi

cat > $W/etc/my.cnf <<EOF
[mysqld]
user = mysql
datadir = $W/mysql
socket = /run/mysqld/mysqld.sock
pid-file = /run/mysqld/mysqld.pid
skip-networking
skip-name-resolve
skip-log-bin
# No TLS: 11.8 otherwise generates an RSA key and self-signed cert on every start (about 13% of a
# WordPress boot profile in new_VioSSLAcceptorFd -> EVP_PKEY_generate). Only the local socket is used.
skip-ssl
log-error = $W/log/mariadb.err
performance_schema = OFF
innodb_buffer_pool_size = $BP
innodb_log_file_size = 8M
innodb_log_buffer_size = 2M
innodb_flush_log_at_trx_commit = $FLUSH
innodb_use_native_aio = 0
innodb_doublewrite = 1
max_connections = 16
thread_cache_size = 4
table_open_cache = 128
table_definition_cache = 400
key_buffer_size = 1M
aria_pagecache_buffer_size = 1M
tmp_table_size = 4M
max_heap_table_size = 4M
sort_buffer_size = 256K
query_cache_type = 0
query_cache_size = 0
character-set-server = utf8mb4
collation-server = utf8mb4_unicode_ci
[client]
socket = /run/mysqld/mysqld.sock
# The 11.8 client requires TLS by default; with the server's skip-ssl it would refuse to connect.
skip-ssl
EOF
# Clients that read the default config (mariadb -e, mariadb-admin without --defaults-file).
mkdir -p /etc/my.cnf.d
printf '[client]\nskip-ssl\n' > /etc/my.cnf.d/wp-client.cnf
# The error log: the log dir is root's; the server runs as mysql.
touch $W/log/mariadb.err && chown mysql:mysql $W/log/mariadb.err

cat > $W/etc/php.ini <<EOF
memory_limit = 128M
max_execution_time = 600
display_errors = Off
log_errors = On
error_log = $W/log/php.err
expose_php = Off
mysqli.default_socket = /run/mysqld/mysqld.sock
realpath_cache_size = 1M
realpath_cache_ttl = 3600
opcache.enable = $OPC
opcache.enable_cli = 0
opcache.memory_consumption = $OPCMB
opcache.interned_strings_buffer = 4
opcache.max_accelerated_files = 4000
opcache.validate_timestamps = 0
opcache.jit = $JIT
opcache.jit_buffer_size = $( [ "$JIT" = off ] && echo 0 || echo ${JITMB}M )
EOF
# Object cache: the APCu extension (Alpine loads it from conf.d when installed) and the drop-in.
OCDROP=$W/www/wp-content/object-cache.php
if [ "$OC" = apcu ]; then
	php84 -m 2>/dev/null | grep -qi '^apcu$' || { echo "wp-start: WP_OBJCACHE=apcu needs php84-pecl-apcu (apk add php84-pecl-apcu)" >&2; exit 1; }
	printf 'apc.enabled = 1\napc.shm_size = %sM\napc.enable_cli = 0\n' "$APCUMB" >> $W/etc/php.ini
	install -m 644 $B/object-cache-apcu.php $OCDROP
else
	rm -f $OCDROP
fi

cat > $W/etc/php-fpm.conf <<EOF
[global]
pid = $R/php/php-fpm.pid
error_log = $W/log/php-fpm.log
daemonize = yes
[www]
user = nginx
group = nginx
listen = $R/php/fpm.sock
listen.owner = nginx
listen.group = nginx
pm = static
pm.max_children = $FPM
pm.max_requests = 0
request_terminate_timeout = 600
clear_env = no
php_admin_value[error_log] = $W/log/php.err
EOF

# Full-page cache snippets (WP_PAGECACHE=1), expanded into nginx.conf below.
PC_HTTP=""; PC_LOC=""
if [ "$PC" = 1 ]; then
	mkdir -p $R/nginx/cache && chown nginx:nginx $R/nginx/cache
	PC_HTTP="	fastcgi_cache_path $R/nginx/cache levels=1:2 keys_zone=wp:2m max_size=16m inactive=10m use_temp_path=off;
	fastcgi_cache_key \"\$request_method\$host\$request_uri\";
	map \$http_cookie \$wp_nocache { default 0; \"~.\" 1; }"
	PC_LOC="			fastcgi_cache wp;
			fastcgi_cache_methods GET HEAD;
			fastcgi_cache_valid 200 301 302 $PCTTL;
			fastcgi_cache_bypass \$wp_nocache;
			fastcgi_no_cache \$wp_nocache;
			fastcgi_ignore_headers Cache-Control Expires;
			fastcgi_cache_lock on;
			add_header X-Cache \$upstream_cache_status always;"
fi
cat > $W/etc/nginx.conf <<EOF
worker_processes 1;
pid $R/nginx/nginx.pid;
error_log $W/log/nginx.err warn;
events { worker_connections 64; }
http {
	include /etc/nginx/mime.types;
	log_format kf '\$msec \$status \$request_time "\$request"';
	access_log $W/log/access.log kf;
	sendfile on;
	keepalive_timeout 30;
	client_body_temp_path $R/nginx/body;
	fastcgi_temp_path $R/nginx/fastcgi;
	proxy_temp_path $R/nginx/proxy;
	uwsgi_temp_path $R/nginx/uwsgi;
	scgi_temp_path $R/nginx/scgi;
	fastcgi_read_timeout 600s;
$PC_HTTP
	server {
		listen 127.0.0.1:80;
		server_name localhost;
		root $W/www;
		index index.php;
		location / { try_files \$uri \$uri/ /index.php?\$args; }
		location ~ \.php\$ {
			try_files \$uri =404;
			include /etc/nginx/fastcgi_params;
			fastcgi_param SCRIPT_FILENAME \$document_root\$fastcgi_script_name;
			fastcgi_pass unix:$R/php/fpm.sock;
$PC_LOC
		}
	}
}
EOF

# MariaDB first: wait for its socket (crash recovery after an unclean stop can take a while).
if [ ! -d $W/mysql/mysql ]; then
	mariadb-install-db --defaults-file=$W/etc/my.cnf --user=mysql --datadir=$W/mysql --skip-test-db --auth-root-authentication-method=socket >$W/log/install-db.log 2>&1
fi
# setsid: MariaDB must outlive the shell that started it (the web kernel boot hook returns).
setsid mariadbd --defaults-file=$W/etc/my.cnf </dev/null >/dev/null 2>&1 &
i=0; while ! mariadb-admin --defaults-file=$W/etc/my.cnf ping >/dev/null 2>&1; do
	i=$((i+1)); [ $i -gt 600 ] && { echo "wp-start: mariadb did not come up" >&2; tail -20 $W/log/mariadb.err >&2; exit 1; }
	sleep 0.2
done
php-fpm84 -y $W/etc/php-fpm.conf -c $W/etc/php.ini
nginx -c $W/etc/nginx.conf
i=0; while [ ! -S $R/php/fpm.sock ]; do i=$((i+1)); [ $i -gt 300 ] && { echo "wp-start: php-fpm socket missing" >&2; exit 1; }; sleep 0.1; done
echo "wp-start: up (bp=$BP fpm=$FPM opcache=$OPC jit=$JIT/${JITMB}M flush=$FLUSH swap=$SWAP pagecache=$PC objcache=$OC)"
