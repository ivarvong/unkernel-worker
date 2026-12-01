#!/bin/bash
# c.sh METHOD PATH [json|@file]: curl local wp dev (token from dev-local/.dev.vars, never printed)
S=$S
TOK=$(grep RUN_TOKEN $S/wp/cf-worker/dev-local/.dev.vars | cut -d= -f2)
B=${BASE:-http://127.0.0.1:8931}
if [ -n "$3" ]; then curl -s --noproxy "*" -m ${TMO:-3600} -X $1 -H "authorization: Bearer $TOK" -H 'content-type: application/json' --data "$3" "$B$2"; else curl -s --noproxy "*" -m ${TMO:-3600} -X $1 -H "authorization: Bearer $TOK" "$B$2"; fi
