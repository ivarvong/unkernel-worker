#!/bin/sh
# SPDX-License-Identifier: MIT
# wp-serve.sh: bring a wp-golden disk up for browsing (the serving VM, not a bench VM). Installs a
# mu-plugin that builds WordPress's absolute URLs from the proxy's X-Forwarded-{Proto,Host,Prefix}
# headers (so links work behind /vm/<id>/http/), starts the stack (wp-start.sh; swap on by default),
# then pre-warms OPcache and the buffer pool with a few local requests in the background
# (WP_WARM_FG=1: in the foreground). Leaves the stack running and returns: it is the web kernel's
# boot hook (/data/web/start.sh, 120 s limit). Run as root:  sudo /data/wp/bin/wp-serve.sh
set -eu
W=/data/wp; B=$W/bin
[ -f $W/golden.json ] || { echo "wp-serve: not a wp-golden disk" >&2; exit 1; }
cat > $W/www/wp-content/mu-plugins/wp-serve-proxy.php <<'PHP'
<?php
// wp-serve: behind the Worker's /vm/<id>/http/ proxy, build absolute URLs from the forwarded headers.
// Without them (the bench, local requests) nothing changes.
$h = $_SERVER['HTTP_X_FORWARDED_HOST'] ?? '';
if ($h !== '' && preg_match('/^[A-Za-z0-9.:-]+$/', $h)) {
	$proto = ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? 'https') === 'http' ? 'http' : 'https';
	$prefix = rtrim($_SERVER['HTTP_X_FORWARDED_PREFIX'] ?? '', '/');
	if ($prefix !== '' && !preg_match('#^(/[A-Za-z0-9._~-]+)+$#', $prefix)) $prefix = '';
	$base = "$proto://$h$prefix";
	if ($proto === 'https') $_SERVER['HTTPS'] = 'on';
	// redirect_canonical compares the request (HTTP_HOST + REQUEST_URI) with home: make them agree, or it loops.
	$_SERVER['HTTP_HOST'] = $h;
	foreach (['option_home', 'option_siteurl'] as $f) add_filter($f, fn() => $base, 99);
	// Requests arrive with the prefix stripped; WordPress parses the path against home's path.
	if ($prefix !== '') $_SERVER['REQUEST_URI'] = $prefix . ($_SERVER['REQUEST_URI'] ?? '/');
}
PHP
WP_SWAP=${WP_SWAP:-1024M} $B/wp-start.sh

# Pre-warm. The first request compiles WordPress into OPcache (13-20 s locally, more in production).
post=$(head -1 $W/bench/posts.txt | cut -d' ' -f2); cat1=$(head -1 $W/bench/categories.txt)
{
	echo 'up() { cut -d" " -f1 /proc/uptime; }'
	echo 't0=$(up)'
	for u in / "$post" "$cat1" "/?s=river" "/wp-json/wp/v2/posts?per_page=5" / "$post"; do
		echo "t=\$(up); c=\$(wget -q -S -O /dev/null 'http://127.0.0.1$u' 2>&1 | awk '/^  HTTP/ { c = \$2 } END { print c }'); echo \"warm $u -> \$c in \$(awk -v a=\$(up) -v b=\$t 'BEGIN { printf \"%.2f\", a - b }') s\""
	done
	echo "echo \"warmed in \$(awk -v a=\$(up) -v b=\$t0 'BEGIN { printf \"%.1f\", a - b }') s\""
} > /run/wp/warm.sh
if [ "${WP_WARM_FG:-0}" = 1 ]; then
	sh /run/wp/warm.sh | tee /run/wp/warm.log
else
	setsid sh /run/wp/warm.sh </dev/null >/run/wp/warm.log 2>&1 &
fi
echo "wp-serve: up; nginx on 127.0.0.1:80; pre-warm log /run/wp/warm.log"
