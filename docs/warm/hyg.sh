# guest: clone hygiene evidence
echo urandom=$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')
echo node_fresh=$(node -e 'console.log(require("crypto").randomBytes(8).toString("hex"))')
kill -USR1 $(cat ~/nr.pid); sleep 0.5; echo node_longlived=$(cat ~/nr)
echo py_fresh=$(python3 -c 'import os;print(os.urandom(8).hex())')
echo machine_id=$(cat /etc/machine-id) hostname=$(hostname) boot_id=$(cat /proc/sys/kernel/random/boot_id)
echo guest_date=$(date +%s) pi_pid=$(pgrep -f 'cli.js --mode rpc' | head -1)
