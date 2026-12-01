#!/bin/bash
# Native baseline for docs/fastapi/README.md: the same Alpine 3.24 packages (x86_64) in a chroot on the host, the
# same guest/fastapi files and provision.sh, uvicorn on 127.0.0.1:$APP_PORT (default 18080; never 8787-8792/16379/16380).
# usage: scripts/fastapi-native.sh <dir> setup|start|stop
set -euo pipefail
D=${1:?dir}; CMD=${2:?setup|start|stop}; R=$D/root; export APP_PORT=${APP_PORT:-18080}
case $APP_PORT in 8787|8788|8789|8790|8791|8792|16379|16380) echo "port $APP_PORT is reserved" >&2; exit 1;; esac
SRC=$(cd "$(dirname "$0")/../guest/fastapi" && pwd)
mnt() { mountpoint -q $R/proc || sudo mount -t proc proc $R/proc; mountpoint -q $R/dev || sudo mount --bind /dev $R/dev; mkdir -p $R/run 2>/dev/null || true; }
inr() { sudo chroot $R /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin APP_PORT=$APP_PORT "$@"; }
case $CMD in
setup)
	mkdir -p $D; [ -f $D/mini.tgz ] || curl -fsSL -o $D/mini.tgz https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-minirootfs-3.24.4-x86_64.tar.gz
	[ -d $R/etc ] || { sudo mkdir -p $R && sudo tar xzf $D/mini.tgz -C $R; }
	sudo cp /etc/resolv.conf $R/etc/; mnt
	inr /sbin/apk add -q sudo
	inr sh -c 'id user >/dev/null 2>&1 || adduser -D user; echo "user ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/user'
	sudo mkdir -p $R/data/app && sudo cp $SRC/* $R/data/app/ && sudo chown -R 1000:1000 $R/data/app
	t0=$(date +%s.%N); inr su user -c "sh /data/app/provision.sh"; t1=$(date +%s.%N)
	echo "native provision wall $(echo "$t1 - $t0" | bc) s" ;;
start) mnt; t0=$(date +%s.%N); inr sh /data/web/start.sh; t1=$(date +%s.%N); echo "native start wall $(echo "$t1 - $t0" | bc) s" ;;
stop) inr sh /data/web/stop.sh || true; sudo umount $R/proc $R/dev 2>/dev/null || true ;;
esac
