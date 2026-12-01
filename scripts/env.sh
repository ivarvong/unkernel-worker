# shellcheck disable=SC1091
# Don't `source` .dev.vars into the world; read keys we need.
ROOT=$(cd "$(dirname "$0")/.." && pwd)
_devvars() { grep "^$1=" "$ROOT/dev/.dev.vars" | head -1 | cut -d= -f2-; }
URL=${URL:-http://127.0.0.1:$(cat "$ROOT/dev/port")}
RUN_TOKEN=${RUN_TOKEN:-$(_devvars RUN_TOKEN)}
export URL RUN_TOKEN ROOT
