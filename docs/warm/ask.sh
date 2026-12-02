# guest: ask.sh "<msg>": send one prompt to the running rpc pi and stream its events (new lines of ~/pi.out) until agent_end.
# Reads ~/pi.out on its own fd, polling every 20 ms at end of file (busybox tail -f polls once per second).
n=$(wc -l < ~/pi.out); id=q$$
exec 3< ~/pi.out
i=0; while [ $i -lt $n ]; do read -r _ <&3; i=$((i+1)); done
printf '{"id":"%s","type":"prompt","message":"%s"}\n' "$id" "$1" > ~/pi.in
buf=
while :; do
	if IFS= read -r l <&3; then
		l="$buf$l"; buf=; printf '%s\n' "$l"
		case "$l" in *'"type":"agent_end"'*) break;; esac
	else
		buf="$buf$l"; sleep 0.02
	fi
done
