#!/bin/bash
# seed.sh i golden layouts...: put golden <golden> (local copy, chunks-gold/) into instance i's local R2, then make its chunk layouts.
B=$S/memtier-devs
G=$B/../chunks-gold; i=$1; g=$2; shift 2
TOK=$(grep RUN_TOKEN $B/tok.vars | cut -d= -f2)
for f in $(awk '{print $1}' $G/keys-$g.txt | grep -v manifest.json) golden/$g/manifest.json; do
  curl -s --noproxy "*" -X PUT -H "authorization: Bearer $TOK" --data-binary @$G/$f http://127.0.0.1:$((9470+i))/dev/r2/$f > /dev/null || echo "FAIL $f"
done
for l in "$@"; do body='{"vm":"mt-util","layout":"'$l'"}'; r=$($B/c.sh $i POST /ci/golden/$g/rechunk "$body" | head -c 300); echo "rechunk $l: $r"; done
