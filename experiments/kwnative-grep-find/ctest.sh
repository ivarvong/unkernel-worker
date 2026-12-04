# The commands each side ran (results/). Same gftest.sh and tree.tar (t/mktree.sh) on both.
# container (Dockerfile.ci, arm64, --cpus 1, -u 1000:1000, /t = t/ + tree.tar read-only, /w = tmpfs):
#   sh /t/gftest.sh grep find /t/tree.tar /w/gf
# guest (local cf dev, grep/find bundled in native slots, run through the kwrun binfmt):
#   sudo sh /data/wasm/install.sh; sh /data/t/gftest.sh /data/wasm/bin/grep /data/wasm/bin/find /data/t/tree.tar /data/w/gf
# negative control (guest busybox): sh /data/t/gftest.sh grep find /data/t/tree.tar /data/w/gfneg
