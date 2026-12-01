# guest: start a long-lived stock pi in rpc mode (stdin = fifo ~/pi.in held open by a tail, stdout -> ~/pi.out), wait for ready
export PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 NODE_COMPILE_CACHE=/home/user/.cache/ncc; cd ~
ms() { read u _ < /proc/uptime; s=${u%.*}; c=${u#*.}; echo $(( s * 1000 + ${c#0} * 10 )); }
rm -f ~/pi.in ~/pi.out; mkfifo ~/pi.in; : > ~/pi.out
setsid sh -c 'exec tail -f /dev/null > /home/user/pi.in' < /dev/null > /dev/null 2>&1 &
t0=$(ms)
setsid sh -c 'node /opt/pi-coding-agent/dist/bundle/cli.js --mode rpc --no-session --model gw/@cf/thinkingmachines/inkling-2-small --thinking low < /home/user/pi.in 2> /home/user/pi.err | sh /home/user/stamp.sh > /home/user/pi.out' < /dev/null > /dev/null 2>&1 &
echo '{"id":"ready","type":"get_state"}' > ~/pi.in
while ! grep -q '"id":"ready"' ~/pi.out; do sleep 0.1; done
echo "rpc_ready_ms=$(( $(ms) - t0 ))"
# a long-lived node holding an in-process CSPRNG (OpenSSL DRBG): on SIGUSR1 it writes 8 random bytes to ~/nr
setsid node -e 'const fs=require("fs"),c=require("crypto");c.randomBytes(8);process.on("SIGUSR1",()=>fs.writeFileSync("/home/user/nr",c.randomBytes(8).toString("hex")+" "+Math.random()+"\n"));setInterval(()=>{},1e9)' < /dev/null > /dev/null 2>&1 &
echo $! > ~/nr.pid
