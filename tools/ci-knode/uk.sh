#!/bin/bash
# uk.sh METHOD PATH [body-file] : curl the unkernel Worker at $UK_URL with `authorization: Bearer <RUN_TOKEN>` read from
# $UK_ENV (a file with a RUN_TOKEN= line; the token is never printed or put on argv). $UK_EXTRA_HEADERS, if set, is a
# file of extra request headers (e.g. for an access proxy in front of your Worker). HDRS=1 prints response headers;
# MEMO_PUT=<b64> adds x-memo-put. The header file is mode 600 under ${TMPDIR:-.} and removed at exit.
set -u
: "${UK_URL:?set UK_URL to your Worker URL}" "${UK_ENV:?set UK_ENV to a file with RUN_TOKEN=}"
umask 077; H=$(mktemp "${TMPDIR:-.}/uk-hdr.XXXXXX") || exit 1; trap 'rm -f "$H"' EXIT
printf 'authorization: Bearer %s\ncontent-type: application/json\n' "$(grep ^RUN_TOKEN= "$UK_ENV" | cut -d= -f2-)" > "$H"
[ -n "${UK_EXTRA_HEADERS:-}" ] && cat "$UK_EXTRA_HEADERS" >> "$H"
[ -n "${MEMO_PUT:-}" ] && printf 'x-memo-put: %s\n' "$MEMO_PUT" >> "$H"
I=; [ "${HDRS:-0}" = 1 ] && I=-i
if [ -n "${3:-}" ]; then curl -sS $I -m "${TO:-120}" -X "$1" "$UK_URL$2" -H @"$H" --data-binary @"$3"; else curl -sS $I -m "${TO:-120}" -X "$1" "$UK_URL$2" -H @"$H"; fi
