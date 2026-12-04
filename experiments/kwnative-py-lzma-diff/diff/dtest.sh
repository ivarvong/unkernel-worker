#!/bin/sh
# dtest.sh DIFF PATCH TREES.tar WORKDIR: diff -ruN, patch -p1 (+ dry-run, -R), identical/binary cases; prints shas, same on any host.
set -u
D=$1 P=$2 T=$3 X=$4; export TZ=UTC LC_ALL=C
rm -rf "$X" && mkdir -p "$X" && cd "$X" && tar xf "$T"
tsha() { (cd "$1" && find . -type f | sort | while read -r f; do sha256sum "$f"; done) | sha256sum | cut -c1-64; }
echo "tree_a $(tsha a) tree_b $(tsha b) files_a $(find a -type f | wc -l) files_b $(find b -type f | wc -l)"
$D -ruN a b > u.patch; echo "diff_ruN rc=$? $(wc -c < u.patch) $(sha256sum < u.patch | cut -c1-64)"
$D -u a/file_io.c b/file_io.c > f.patch; echo "diff_u_file rc=$? $(wc -c < f.patch) $(sha256sum < f.patch | cut -c1-64)"
$D -r a b > n.out; echo "diff_normal rc=$? $(sha256sum < n.out | cut -c1-64)"
$D -u --label x --label y a/xz.1 b/xz.1 > l.patch; echo "diff_label rc=$? $(sha256sum < l.patch | cut -c1-64)"
$D -ruN a a > s.out; echo "diff_same rc=$? $(wc -c < s.out)"
$D c/blob_a.bin c/blob_b.bin; echo "diff_binary rc=$?"
$D a/nonexistent b/x 2>&1 | sed 's/^[^:]*diff: /diff: /'; echo "diff_missing"
cp -R a p && cd p
$P -p1 --dry-run < ../u.patch > ../dry.out 2>&1; echo "patch_dry rc=$? $(sha256sum < ../dry.out | cut -c1-64) tree $(tsha .)"
$P -p1 < ../u.patch > ../apply.out 2>&1; echo "patch_apply rc=$? $(sha256sum < ../apply.out | cut -c1-64)"
cd ..; echo "patched_tree $(tsha p) equals_b $([ "$(tsha p)" = "$(tsha b)" ] && echo yes || echo no)"
cd p; $P -p1 -R < ../u.patch > ../rev.out 2>&1; echo "patch_R rc=$?"; cd ..
echo "reversed_tree $(tsha p) equals_a $([ "$(tsha p)" = "$(tsha a)" ] && echo yes || echo no)"
cd p; $P -p1 --dry-run -f < ../f.patch >/dev/null 2>&1; echo "patch_already_reversed_ok rc=$?"; $P -p1 -f < ../u.patch >/dev/null 2>&1; $P -p1 -f < ../u.patch > ../rej.out 2>&1; echo "patch_reapply rc=$? rej=$(find . -name '*.rej' | wc -l)"; cd ..
