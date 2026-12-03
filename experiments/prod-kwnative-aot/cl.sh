#!/bin/sh
# cl4.sh <stock|W4> <url> <label>: git clone; wall s (uptime), index-pack child s (trace2), idx sha256, packs MB
V=$1 U=$2 L=$3
case $V in stock) G="/usr/bin/git";; W) G="env GIT_EXEC_PATH=/home/user/wx /usr/bin/git";; esac
cd /home/user && rm -rf c-$L ev-$L.json
s=$(cut -d' ' -f1 /proc/uptime)
env GIT_TRACE2_EVENT=/home/user/ev-$L.json $G clone -q $U c-$L > o-$L.txt 2>&1; rc=$?
e=$(cut -d' ' -f1 /proc/uptime)
cid=$(grep '"child_start"' ev-$L.json | grep '"index-pack"' | sed 's/.*"child_id":\([0-9]*\).*/\1/' | head -1)
cs=$(grep '"child_start"' ev-$L.json | grep "\"child_id\":$cid," | sed 's/.*"t_rel":\([0-9.]*\).*/\1/' | head -1)
ip=$(grep '"child_exit"' ev-$L.json | grep "\"child_id\":$cid," | sed 's/.*"t_rel":\([0-9.]*\).*/\1/' | head -1)
echo "CL $V $L rc=$rc clone_s=$(echo "$e $s" | awk '{printf "%.2f", $1-$2}') ip_start=$cs ip_exit=$ip idx=$(sha256sum c-$L/.git/objects/pack/*.idx 2>/dev/null | cut -c1-16) packKB=$(du -k c-$L/.git/objects/pack/*.pack 2>/dev/null | cut -f1) $(tail -c 200 o-$L.txt | tr '\n' ' ')"
rm -rf c-$L
