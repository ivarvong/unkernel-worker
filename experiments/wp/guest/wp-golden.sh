#!/bin/sh
# SPDX-License-Identifier: MIT
# wp-golden.sh: from a fresh VM (empty /data), install WordPress on Alpine 3.24 and seed it
# deterministically; at the end the stack is stopped cleanly, downloads and the build swapfile are
# deleted and /data is trimmed, so the disk is ready to export as a golden disk. Run as root, with
# the other wp-bench files next to it (the host driver installs them into /data/wp/bin first).
#
#   sudo env WP_POSTS=1000 WP_SEED=1 /data/wp/bin/wp-golden.sh
#
# WP_PHASE splits it for hosts with a CPU limit per invocation (production: 300 s): apk, download
# (both need the network, so run each in its own /run/), build (install, seed, finish: no network, so
# it can run as a save-and-resume job). Default: all. Each phase is skipped if it already ran.
#
# Pinned inputs (verified by sha256):
#   WordPress 7.1.5, GitHub mirror tarball (codeload.github.com, the strict egress allowlist has it;
#     wordpress.org is not on it)
#   wp-cli 2.12.0 phar, from the wp-cli/builds repo at a fixed commit (codeload.github.com; the
#     release asset redirects to release-assets.githubusercontent.com, which is not on the list).
#     Same bytes as the v2.12.0 release asset.
#   Alpine packages from v3.24 main + community at whatever revision the mirror serves; the
#     versions installed are recorded in /data/wp/golden.json.
# Writes /data/wp/golden.json (versions, counts, sizes, phase timings) and prints it last.
set -eu
W=/data/wp; B=$W/bin
POSTS=${WP_POSTS:-1000}; SEED=${WP_SEED:-1}
WP_VER=7.1.5
WP_URL=https://codeload.github.com/WordPress/WordPress/tar.gz/refs/tags/$WP_VER
WP_SHA=577954a6c8a0e7c47604153c247f481115e8e3939438daef5e2154848fa9e45e
CLI_COMMIT=186e112d601e8487acb4b3ac17ea537c51a4d1cd
CLI_URL=https://codeload.github.com/wp-cli/builds/tar.gz/$CLI_COMMIT
CLI_SHA=ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c
PKGS="nginx php84 php84-fpm php84-opcache php84-mysqli php84-mbstring php84-phar php84-ctype php84-dom php84-xml php84-fileinfo php84-iconv php84-openssl php84-curl php84-tokenizer php84-session mariadb mariadb-client tar"

up() { cut -d' ' -f1 /proc/uptime; }
T=""; tp=$(up)
# Phase times go to a file: in phased builds each phase is its own boot.
mark() { now=$(up); echo "\"$1\":$(awk -v a=$now -v b=$tp 'BEGIN { printf "%.1f", a - b }')" >> $W/.phase/times; tp=$now; echo "wp-golden: $1 done" >&2; }
retry() { n=0; until "$@"; do n=$((n+1)); [ $n -ge 4 ] && return 1; echo "wp-golden: retry $n: $*" >&2; sleep 3; done; }
fetch_verify() { # url sha256 out: download, check, keep
	retry wget -q -O "$3" "$1"
	echo "$2  $3" | sha256sum -c - >/dev/null || { echo "wp-golden: sha256 mismatch for $1" >&2; exit 1; }
}

PHASE=${WP_PHASE:-all}
want() { [ "$PHASE" = all ] || [ "$PHASE" = "$1" ]; }
[ -f $W/golden.json ] && { echo "wp-golden: $W/golden.json exists: this disk is already a golden" >&2; exit 1; }
mkdir -p $W/src $W/bench $W/.phase

# 1. Packages.
if want apk && [ ! -f $W/.phase/apk ]; then
grep -q '/v3.24/community' /etc/apk/repositories || echo https://dl-cdn.alpinelinux.org/alpine/v3.24/community >> /etc/apk/repositories
retry apk update -q
retry apk add -q --no-progress $PKGS
mark apk; touch $W/.phase/apk; sync
fi

if want download && [ ! -f $W/.phase/download ]; then

# 2. WordPress and wp-cli. Only the default theme (twentytwentyfive) is kept; no bundled plugins.
fetch_verify $WP_URL $WP_SHA $W/src/wp.tgz
rm -rf $W/www; mkdir -p $W/www
tar xzf $W/src/wp.tgz -C $W/www --strip-components=1
( cd $W/www/wp-content/themes && for t in *; do [ "$t" = twentytwentyfive ] || [ "$t" = index.php ] || rm -rf "$t"; done )
rm -rf $W/www/wp-content/plugins/akismet $W/www/wp-content/plugins/hello.php
rm -f $W/src/wp.tgz
retry sh -c "wget -q -O- $CLI_URL | tar xzf - -C $W/src --strip-components=2 builds-$CLI_COMMIT/phar/wp-cli-release.phar"
echo "$CLI_SHA  $W/src/wp-cli-release.phar" | sha256sum -c - >/dev/null || { echo "wp-golden: wp-cli sha256 mismatch" >&2; exit 1; }
install -m 755 $W/src/wp-cli-release.phar $B/wp
rm -rf $W/src
mark download; touch $W/.phase/download; sync
fi
want build || { echo "wp-golden: phase $PHASE done"; exit 0; }
[ -f $W/.phase/apk ] && [ -f $W/.phase/download ] || { echo "wp-golden: run phases apk and download first" >&2; exit 1; }

# 3. Database, wp-config.php, install. Seeding needs more RAM than a small guest has, so the build
#    runs with a swapfile (deleted again at the end).
WP_SWAP=${WP_BUILD_SWAP:-512M} WP_FLUSH=2 $B/wp-start.sh >&2
mariadb -e "CREATE DATABASE IF NOT EXISTS wordpress CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
	CREATE USER IF NOT EXISTS 'wp'@'localhost' IDENTIFIED BY 'wp-bench'; GRANT ALL ON wordpress.* TO 'wp'@'localhost';"
wp() { php84 -d memory_limit=256M $B/wp --allow-root --path=$W/www "$@"; }
# Fixed salts (deterministic cookies and nonces); no cron spawns, no update checks, no outbound HTTP.
salts=""; for k in AUTH_KEY SECURE_AUTH_KEY LOGGED_IN_KEY NONCE_KEY AUTH_SALT SECURE_AUTH_SALT LOGGED_IN_SALT NONCE_SALT; do
	salts="${salts}define('$k', 'wp-bench-$k-not-a-secret');
"; done
printf "%sdefine('DISABLE_WP_CRON', true);\ndefine('AUTOMATIC_UPDATER_DISABLED', true);\ndefine('WP_HTTP_BLOCK_EXTERNAL', true);\ndefine('WP_POST_REVISIONS', false);\n" "$salts" |
	wp config create --dbname=wordpress --dbuser=wp --dbpass=wp-bench --dbhost=localhost:/run/mysqld/mysqld.sock --skip-check --skip-salts --extra-php --force >&2
wp core install --url=http://localhost --title="WP Bench" --admin_user=admin --admin_password=wp-bench-admin --admin_email=admin@example.invalid --skip-email >&2
wp post delete 1 2 3 --force >/dev/null 2>&1 || true   # Hello world, Sample Page, Privacy Policy draft
wp option update blogdescription "A deterministic WordPress benchmark" >&2
wp option update timezone_string UTC >&2
wp option update posts_per_page 10 >&2
wp option update default_pingback_flag 0 >&2
wp option update default_ping_status closed >&2
wp option update comment_moderation 0 >&2
wp option update comment_previously_approved 1 >&2
wp rewrite structure '/%year%/%monthnum%/%postname%/' >&2
# Benchmark posts every comment from one IP: no flood or duplicate checks.
mkdir -p $W/www/wp-content/mu-plugins
cat > $W/www/wp-content/mu-plugins/wp-bench.php <<'EOF'
<?php
// wp-bench: the load generator posts every comment from 127.0.0.1, so no flood check.
add_filter('wp_is_comment_flood', '__return_false', 99);
remove_action('check_comment_flood', 'check_comment_flood_db');
EOF
mark install

# 4. Content.
wp eval-file $B/seed.php "$POSTS" "$SEED" $W/bench >&2
wp rewrite flush >&2
wp transient delete --all >&2 || true
mark seed

# 5. Counts and sizes, then a clean stop; drop the build swapfile and trim the freed blocks.
counts=$(mariadb -N -e "SELECT CONCAT('\"posts\":',(SELECT COUNT(*) FROM wordpress.wp_posts WHERE post_type='post' AND post_status='publish'),
	',\"pages\":',(SELECT COUNT(*) FROM wordpress.wp_posts WHERE post_type='page'),
	',\"comments\":',(SELECT COUNT(*) FROM wordpress.wp_comments),
	',\"users\":',(SELECT COUNT(*) FROM wordpress.wp_users),
	',\"terms\":',(SELECT COUNT(*) FROM wordpress.wp_terms),
	',\"dbMiB\":',(SELECT ROUND(SUM(data_length+index_length)/1048576,2) FROM information_schema.tables WHERE table_schema='wordpress'))")
sums=$(md5sum $W/bench/posts.txt | cut -c1-12)
$B/wp-stop.sh >&2
swapoff $W/swapfile 2>/dev/null || true
rm -f $W/swapfile
rm -f $W/log/*
mark finish
T=$(paste -sd, $W/.phase/times)
rm -rf $W/.phase
sync
trim=$(fstrim -v /data 2>&1 | tr -d '"' || true)
vers=$(apk info -v 2>/dev/null | grep -E '^(nginx|php84|php84-fpm|php84-opcache|mariadb)-[0-9]' | sort | tr '\n' ' ' | sed 's/ $//')
du_www=$(du -sk $W/www | cut -f1); du_db=$(du -sk $W/mysql | cut -f1)
used=$(df -k /data | awk 'NR==2 { print $3 }')
printf '{"name":"wp-%s-p%s-s%s","wordpress":"%s","wpcli":"2.12.0","packages":"%s","posts_requested":%s,"seed":%s,%s,"postsListMd5":"%s","duKiB":{"www":%s,"mysql":%s},"dataUsedKiB":%s,"fstrim":"%s","buildSec":{%s}}\n' \
	"$WP_VER" "$POSTS" "$SEED" "$WP_VER" "$vers" "$POSTS" "$SEED" "$counts" "$sums" "$du_www" "$du_db" "$used" "$trim" "$T" > $W/golden.json
sync
cat $W/golden.json
