#!/bin/bash
# SPDX-License-Identifier: MIT
# e2e.sh [--full] [--only a,b,...]: unkernel end to end, locally, in one command.
# Starts `cf dev` on the dev-local config (VM, CI and Platform in one Worker) on a free port, in a fresh temporary
# directory (its own state, throwaway tokens; never the repository's .env), runs tools/e2e.mjs (one PASS/FAIL line per
# stage), and removes everything, also on failure or Ctrl-C. Exit 0 only if every stage passed.
#   --kprof  profiling on (KPROF_PERIOD=100000 in the dev server) and the "prof" stage
#   --slow-store MS  add MS of latency after each data-disk commit (prod-like slow swap-out; E2E_HOOKS)
#   --nativefn  the "nativefn" stage (tools/nativefn; skipped if not built). The dev server gets NATIVE_FN=${NATIVE_FN:-1}:
#            NATIVE_FN=0 ./e2e.sh --nativefn --only nativefn shows the stage failing with the host side off
#   --llmgw  the "llmgw" stage: the LLM gateway (src/net.ts) on, against tools/llmgw-mock.mjs with a random canary key
#   --ssh       the "ssh" stage: dropbear in a web kernel over the WebSocket forward (src/ssh.ts; SSH_TCP=1), key auth,
#            wrong key refused, only guest port 22, two warm clones with different host keys. Needs the stock ssh client
#            and guest egress to the Alpine mirror (apk add dropbear tmux); no LLM
#   --warm      the "warm" stage: warm images (src/warm.ts), an image and two clones, no LLM
#   --llmgw-ai  the "llmgw/ai" stage: the gateway's Workers AI mode (LLM_UPSTREAM=binding) against the recorded fake
#            binding (src/llm-fake.ts, E2E_HOOKS); no network, no spend. Not together with --llmgw (one mode per server)
#   --full   the slow variants too (the stock node shim, a 2x-RAM hog in the terminal)
#   --url U --secrets-file F   run the stages against a deployed Worker at U instead (tokens VM_TOKEN and
#            RUN_TOKEN read from F, never printed; nothing is started or created locally). E2E_HEADERS='{"h":"v"}'
#            in the environment adds headers to every request (e.g. an access proxy in front of the Worker)
#   --only   just these stages: auth run+sync net node reset reset/data clock swap/run job swap/job http base-image isolate terminal ci [swap/terminal] [nativefn] [llmgw] [llmgw/ai]
# Don't edit src/ or unkernel/js/ while it runs: cf dev reloads on a change and kills the runs in flight.
# WRANGLER_REGISTRY_PATH is private to the run: local dev sessions otherwise share one registry
# (~/Library/Preferences/.wrangler/registry), and another session of a worker named unkernel-dev starting or
# stopping would hot-reload this one mid-run (and this one would disturb theirs).
set -uo pipefail
CF=$(cd "$(dirname "$0")" && pwd)
FULL=0 ONLY="" URL="" SECRETS="" KPROF=0 SLOW=0 NFN=0 LLMGW=0 LLMAI=0
while [ $# -gt 0 ]; do
	case "$1" in
		--full) FULL=1 ;;
		--kprof) KPROF=1 ;;
		--nativefn) NFN=1 ;;
		--llmgw) LLMGW=1 ;;
		--llmgw-ai) LLMAI=1 ;;
		--warm) WARM=1 ;;
		--ssh) SSH=1 ;;
		--slow-store) SLOW=${2:-0}; shift ;;
		--only) ONLY=${2:-}; shift ;;
		--url) URL=${2:-}; shift ;;
		--secrets-file) SECRETS=${2:-}; shift ;;
		-h|--help) sed -n '3,17p' "$0"; exit 0 ;;
		*) echo "unknown argument $1" >&2; exit 2 ;;
	esac
	shift
done
T0=$(date +%s)
if [ -n "$URL" ]; then
	[ -f "$SECRETS" ] || { echo "--url needs --secrets-file with VM_TOKEN and RUN_TOKEN" >&2; exit 2; }
	tok() { grep "^$1=" "$SECRETS" | head -1 | cut -d= -f2-; }
	echo "remote: $URL"
	E2E_BASE="${URL%/}" E2E_RUN_TOKEN="$(tok RUN_TOKEN)" E2E_VM_TOKEN="$(tok VM_TOKEN)" E2E_FULL=$FULL E2E_ONLY=$ONLY E2E_KPROF=$KPROF E2E_NATIVEFN=$NFN node "$CF/tools/e2e.mjs"
	RC=$?; echo "e2e: $([ $RC = 0 ] && echo PASS || echo FAIL) in $(( $(date +%s) - T0 )) s"; exit $RC
fi
W=$(mktemp -d "${TMPDIR:-/tmp}/unkernel-e2e.XXXXXX") || exit 1
DEV="" MOCK=""
cleanup() {
	[ -n "$MOCK" ] && kill "$MOCK" 2>/dev/null
	if [ -n "$DEV" ]; then
		kill -TERM -- "-$DEV" 2>/dev/null
		for _ in $(seq 1 50); do kill -0 -- "-$DEV" 2>/dev/null || break; perl -e 'select(undef,undef,undef,0.1)'; done
		kill -KILL -- "-$DEV" 2>/dev/null
	fi
	rm -rf "$W"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# Local workerd has no 128 MB isolate limit and puts every object in one isolate, so the isolate memory budget
# (src/isolate.ts) is raised to 1024 MiB here; the "isolate" stage asks for the production 110 MiB itself (E2E_HOOKS).
# The dev-local config, with its paths made absolute, in the temporary directory: cf dev keeps its state
# (.cloudflare/, .wrangler/) next to the config, so every run starts from an empty disk, registry and R2.
for f in cloudflare.config.ts wrangler.config.ts package.json; do sed "s#\"\.\./#\"$CF/#g" "$CF/dev-local/$f" > "$W/$f"; done
ln -s "$CF/node_modules" "$W/node_modules"
export WRANGLER_REGISTRY_PATH="$W/registry"
mkdir -p "$WRANGLER_REGISTRY_PATH"
RUN_TOKEN=$(openssl rand -hex 24) VM_TOKEN=$(openssl rand -hex 24)
( umask 077; printf 'VM_TOKEN=%s\nRUN_TOKEN=%s\nISOLATE_BUDGET_MIB=1024\nE2E_HOOKS=1\n' "$VM_TOKEN" "$RUN_TOKEN" > "$W/.dev.vars"; [ $KPROF = 1 ] && echo KPROF_PERIOD=100000 >> "$W/.dev.vars"; [ "$SLOW" != 0 ] && echo "E2E_SAVE_DELAY_MS=$SLOW" >> "$W/.dev.vars"; [ $NFN = 1 ] && echo "NATIVE_FN=${NATIVE_FN:-1}" >> "$W/.dev.vars"; [ "${SSH:-0}" = 1 ] && echo SSH_TCP=1 >> "$W/.dev.vars" )
free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
PORT=$(free_port) IPORT=$(free_port)
if [ $LLMAI = 1 ]; then
	( umask 077; printf 'LLM_GATEWAY=1\nLLM_UPSTREAM=binding\nLLM_FAKE_AI=1\nLLM_BUDGET=12\nLLM_TOKEN_BUDGET=700\nLLM_MAX_TOKENS=1024\nLLM_REASONING_MAX=low\n' >> "$W/.dev.vars" )
fi
if [ $LLMGW = 1 ]; then
	# The LLM gateway against a local mock upstream; the key is a fresh canary that only .dev.vars holds.
	MPORT=$(free_port)
	( umask 077; printf 'LLM_GATEWAY=1\nLLM_UPSTREAM=http://127.0.0.1:%s\nLLM_API_KEY=%s\nLLM_BUDGET=12\n' "$MPORT" "$(openssl rand -hex 24)" >> "$W/.dev.vars" )
	DEV_VARS="$W/.dev.vars" MOCK_LOG="$W/llm-mock.jsonl" MOCK_PORT=$MPORT node "$CF/tools/llmgw-mock.mjs" > "$W/llm-mock.out" 2>&1 &
	MOCK=$!
	touch "$W/llm-mock.jsonl"
fi

set -m # the dev server gets its own process group, so cleanup stops workerd too
( cd "$W" && exec "$CF/node_modules/.bin/cf" dev --port "$PORT" --ip 127.0.0.1 --inspector-port "$IPORT" > "$W/dev.log" 2>&1 ) &
DEV=$!
set +m
for _ in $(seq 1 600); do
	grep -q "Ready on" "$W/dev.log" 2>/dev/null && break
	kill -0 "$DEV" 2>/dev/null || break
	perl -e 'select(undef,undef,undef,0.1)'
done
if ! grep -q "Ready on" "$W/dev.log"; then
	echo "FAIL  dev server did not start"; tail -30 "$W/dev.log"; exit 1
fi
echo "dev server on 127.0.0.1:$PORT after $(( $(date +%s) - T0 )) s (state in $W, removed at exit)"

E2E_BASE="http://127.0.0.1:$PORT" E2E_RUN_TOKEN="$RUN_TOKEN" E2E_VM_TOKEN="$VM_TOKEN" E2E_FULL=$FULL E2E_ONLY=$ONLY E2E_KPROF=$KPROF E2E_NATIVEFN=$NFN \
	E2E_LLMGW=$LLMGW E2E_LLMGW_AI=$LLMAI E2E_WARM=${WARM:-0} E2E_SSH=${SSH:-0} E2E_LLM_TOKEN_BUDGET=700 E2E_LLM_BUDGET=12 E2E_DEV_VARS="$W/.dev.vars" E2E_LLM_MOCK_LOG="$W/llm-mock.jsonl" E2E_DEV_LOG="$W/dev.log" E2E_STATE_DIR="$W/.cloudflare" \
	E2E_LOG="$W/fail.log" node "$CF/tools/e2e.mjs"
RC=$?
if [ $RC != 0 ]; then
	echo "---- failing stages (details)"; [ -f "$W/fail.log" ] && tail -c 6000 "$W/fail.log"
	echo "---- dev server log (end)"; grep -v -E '^\[wrangler:info\] (GET|POST|PATCH|DELETE) ' "$W/dev.log" | tail -40
fi
echo "e2e: $([ $RC = 0 ] && echo PASS || echo FAIL) in $(( $(date +%s) - T0 )) s"
exit $RC
