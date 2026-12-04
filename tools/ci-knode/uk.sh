#!/bin/bash
# uk.sh METHOD PATH [body-file] : curl a deployed unkernel Worker (UK_URL) with the bearer RUN_TOKEN from UK_ENV (a file
# with RUN_TOKEN=) and, if set, UK_ACCESS_TOKEN as cf-access-token; neither is printed. HDRS=1 prints response headers;
# MEMO_PUT=<b64> adds x-memo-put. The header file is under UK_TMP (default .), mode 600, removed at exit.
: "${UK_URL:?set UK_URL}" "${UK_ENV:?set UK_ENV}"
umask 077; H=${UK_TMP:-.}/hdr.$$; trap 'rm -f $H' EXIT
printf 'authorization: Bearer %s\ncontent-type: application/json\n' "$(grep ^RUN_TOKEN= "$UK_ENV" | cut -d= -f2-)" > $H
[ -n "$UK_ACCESS_TOKEN" ] && printf 'cf-access-token: %s\n' "$UK_ACCESS_TOKEN" >> $H
[ -n "$MEMO_PUT" ] && printf 'x-memo-put: %s\n' "$MEMO_PUT" >> $H
I=; [ "${HDRS:-0}" = 1 ] && I=-i
if [ -n "$3" ]; then curl -sS $I -m ${TO:-120} -X "$1" "$UK_URL$2" -H @$H --data-binary @"$3"; else curl -sS $I -m ${TO:-120} -X "$1" "$UK_URL$2" -H @$H; fi
