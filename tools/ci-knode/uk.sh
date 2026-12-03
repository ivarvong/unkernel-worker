#!/bin/bash
# uk.sh METHOD PATH [body-file] : curl unkernel-mpl with bearer + Access headers (never printed). HDRS=1 prints response
# headers; MEMO_PUT=<b64> adds x-memo-put. Header file in the work folder, mode 600, removed at exit.
W=~/.pi/agent/work/2026-12-03-unkernel-ci-rework
U=https://unkernel-mpl.ivar-individual-account.workers.dev
umask 077; H=$W/tmp/hdr.$$; trap 'rm -f $H' EXIT
AT=$(cloudflared access token -app=$U 2>/dev/null)
printf 'authorization: Bearer %s\ncf-access-token: %s\ncontent-type: application/json\n' "$(grep ^RUN_TOKEN= $W/.env | cut -d= -f2-)" "$AT" > $H
[ -n "$MEMO_PUT" ] && printf 'x-memo-put: %s\n' "$MEMO_PUT" >> $H
I=; [ "${HDRS:-0}" = 1 ] && I=-i
if [ -n "$3" ]; then curl -sS $I -m ${TO:-120} -X "$1" "$U$2" -H @$H --data-binary @"$3"; else curl -sS $I -m ${TO:-120} -X "$1" "$U$2" -H @$H; fi
