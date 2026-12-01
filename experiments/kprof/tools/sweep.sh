#!/bin/bash
# sweep.sh "label mem period" ...: run wprun.sh for each spec in turn.
S=$S
for spec in "$@"; do set -- $spec; "$S/kprof/tools-kp/wprun.sh" "$1" "$2" "$3" --n 100; done
