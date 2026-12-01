# guest: cold stock pi -p (json mode), its stdout streamed
export PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0; cd ~
node /opt/pi-coding-agent/dist/bundle/cli.js --no-session --model gw/@cf/thinkingmachines/inkling-2-small --thinking low --mode json "$1" 2>/dev/null < /dev/null
