# Warm images: scripts used for the measurements (src/warm.ts)
- `pistart.sh` (guest): start stock pi `--mode rpc --no-session` on a fifo, stdout stamped by `stamp.sh` into ~/pi.out; also a long-lived node holding an in-process CSPRNG.
- `ask.sh` (guest): send one prompt to the running pi and stream its events until `agent_end` (reads ~/pi.out on its own fd, 20 ms poll at EOF).
- `hyg.sh` (guest): per-clone hygiene evidence (urandom, fresh and long-lived node RNG, python, machine-id, hostname, clock).
- `cold.sh` (guest): cold stock `pi -p --mode json` (stdin from /dev/null: pi otherwise waits for EOF on the exec pipe).
- `uk.py` (host): client for `POST /vm/<vm>/web/exec` (streamed; one client timer from the request send) and `POST /warm/<name>[/clone]`.
- `clone_ask.sh` (host): clone, first prompt (the restore happens in it), hygiene, second prompt.
