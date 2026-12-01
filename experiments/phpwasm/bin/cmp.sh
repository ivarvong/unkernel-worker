#!/bin/sh
# cmp.sh A B: fetch the same URLs from two servers (warm twice) and compare bodies with ports stripped.
A=$1; B=$2; L=$(dirname $0)/../site/bench
for u in / /page/3/ "$(sed -n 5p $L/posts.txt | cut -d' ' -f2)" "$(sed -n 2p $L/categories.txt)" "/?s=$(sed -n 3p $L/search.txt)" "/wp-json/wp/v2/posts?per_page=10&page=4" "/wp-json/wp/v2/posts/$(sed -n 7p $L/posts.txt | cut -d' ' -f1)"; do
  for i in 1 2; do a=$(curl -s "$A$u" | sed -E 's/127\.0\.0\.1:84[0-9][0-9]/H/g; s/127\.0\.0\.1\\\/:84[0-9][0-9]/H/g' | shasum | cut -c1-12); b=$(curl -s "$B$u" | sed -E 's/127\.0\.0\.1:84[0-9][0-9]/H/g' | shasum | cut -c1-12); done
  echo "$( [ $a = $b ] && echo same || echo DIFF ) $a $b $u"
done
