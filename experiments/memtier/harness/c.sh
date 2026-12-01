#!/bin/bash
# c.sh i METHOD PATH [json|@file]: curl memtier dev instance i (token never printed)
B=$S/memtier-devs
TOK=$(grep RUN_TOKEN $B/tok.vars | cut -d= -f2); U=http://127.0.0.1:$((9470+$1))$3
if [ -n "$4" ]; then curl -s --noproxy "*" -m ${TMO:-3600} -X $2 -H "authorization: Bearer $TOK" -H 'content-type: application/json' --data-binary "$4" "$U"; else curl -s --noproxy "*" -m ${TMO:-3600} -X $2 -H "authorization: Bearer $TOK" "$U"; fi
