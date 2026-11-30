#!/bin/bash
# leafs.sh <run label>: leaf.ts with the debug symbol dumps (Alpine 3.24 musl-dbg, php84-dbg, openssl-dbg)
D=$S/kperf-dl; K=$S/kperf
exec node $K/tools-kperf/leaf.ts $K/runs/$1.kwtel.gz $K/runs/$1.syms.json /lib/ld-musl-aarch64.so.1=$D/musl.nm /usr/sbin/php-fpm84=$D/php-fpm.nm /usr/lib/php84/modules/opcache.so=$D/opcache.nm /usr/bin/php84=$D/php.nm /usr/lib/libcrypto.so.3=$D/crypto.nm
