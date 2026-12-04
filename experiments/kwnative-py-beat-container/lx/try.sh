#!/bin/sh
cd /r/$1; shift
s=$(date +%s.%N); python3 -B -m unittest discover "$@" 2>&1 | tail -4; e=$(date +%s.%N); echo "wall=$(echo "$e $s" | awk '{printf "%.3f", $1-$2}')"
