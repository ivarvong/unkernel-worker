#!/bin/sh
# SPDX-License-Identifier: MIT
# install.sh, run as root in the guest after every boot: wasm programs (magic \0asm, version 1) run through
# /data/wasm/kwrun, so the tools in /data/wasm/bin answer to their plain names once that directory is on PATH.
# It replaces the image's own "wasi" binfmt_misc entry (an in-guest interpreter) for the life of the boot.
set -e
[ -e /proc/sys/fs/binfmt_misc/wasi ] && echo -1 > /proc/sys/fs/binfmt_misc/wasi
[ -e /proc/sys/fs/binfmt_misc/kwrun ] && echo -1 > /proc/sys/fs/binfmt_misc/kwrun
printf ':kwrun:M::\\x00asm\\x01\\x00\\x00\\x00::/data/wasm/kwrun:' > /proc/sys/fs/binfmt_misc/register
