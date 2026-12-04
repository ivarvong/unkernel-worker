#!/bin/bash
# warm.sh: warm in-boot per-run times. For each workload, request A = install + prep + R1 reps, B = same with R2 reps;
# per-run warm = (wall_B - wall_A) / (R2 - R1). n=3 pairs, interleaved. One request at a time.
cd "$(dirname "$0")"
I="sudo sh /data/wasm/install.sh >/dev/null"; P='export PATH=/data/wasm/lbin:$PATH;'
JQV="cd /tmp && jq . /data/b/payload-1mb.json | /usr/bin/sha256sum | cut -c1-16"
X="rm -rf /tmp/x && mkdir /tmp/x && tar xzf /data/b/tree.tgz -C /tmp/x"
XV="(cd /tmp/x && find tree -type f | sort | xargs /usr/bin/sha256sum | /usr/bin/sha256sum | cut -c1-16)"
C="tar czf /tmp/t2.tgz -C /tmp/x tree"
CV="/usr/bin/wc -c < /tmp/t2.tgz"
reps() { local n=$1; shift; local a=(); for ((k=0;k<n;k++)); do a+=("$*"); done; printf '%s\0' "${a[@]}"; }
run() { # tag R prep... -- rep -- verify
  local tag=$1 R=$2 prep=$3 rep=$4 ver=$5; local cmds=("$I" "$prep"); for ((k=0;k<R;k++)); do cmds+=("$rep"); done; cmds+=("$ver")
  ./client.py run kwn64 "$tag" "${cmds[@]}"
}
for i in 1 2 3; do
  for R in 1 6; do run w-njq-r$R-$i $R "$P $JQV" "$P cd /tmp && jq . /data/b/payload-1mb.json >/dev/null" "$P $JQV"; done
  for R in 1 6; do run w-ntx-r$R-$i $R "$P $X" "$P $X" "$P $X && $XV"; done
  for R in 1 6; do run w-ntc-r$R-$i $R "$P $X" "$P $C" "$P $C && $CV"; done
  for R in 1 4; do run w-sys-r$R-$i $R "/data/wasm/test/syscost 0" "/data/wasm/test/syscost 2000000" "true"; done
  for R in 1 4; do run w-ijq-r$R-$i $R "/usr/bin/$JQV" "cd /tmp && /usr/bin/jq . /data/b/payload-1mb.json >/dev/null" "/usr/bin/$JQV"; done
  for R in 1 4; do run w-itx-r$R-$i $R "${X//tar /bsdtar }" "${X//tar /bsdtar }" "${X//tar /bsdtar } && $XV"; done
  for R in 1 4; do run w-itc-r$R-$i $R "${X//tar /bsdtar }" "${C//tar /bsdtar }" "${C//tar /bsdtar } && $CV"; done
done
echo WARM-DONE
