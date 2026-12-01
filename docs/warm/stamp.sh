# guest: prefix each stdin line with ms since boot (/proc/uptime, no fork)
while IFS= read -r l; do read u _ < /proc/uptime; s=${u%.*}; c=${u#*.}; echo "$(( s * 1000 + ${c#0} * 10 )) $l"; done
