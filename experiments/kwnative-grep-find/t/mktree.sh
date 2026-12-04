#!/bin/sh
# mktree.sh GREP_TARBALL OUT.tar: the test tree, grep-3.11's own source (lib/ src/ tests/ doc/ m4/ ...: about 1,000 files
# in many directories, hidden .version files) plus a hidden directory, an empty file, an empty directory and a
# binary file, packed with fixed owner and the source mtimes so both sides extract the same tree.
set -eu
d=$(mktemp -d "${TMPDIR:-.}/mktree.XXXXXX"); tar -C "$d" -xf "$1"; r=$d/grep-3.11
mkdir -p "$r/.hidden/sub" "$r/emptydir"; printf 'int main(void){return 0;}\nTODO hidden\n' > "$r/.hidden/sub/h.c"
: > "$r/empty.txt"; printf 'TODO\0bin\001\002 main\n' > "$r/bin.dat"
touch -t 202401010000 "$r/.hidden/sub/h.c" "$r/.hidden/sub" "$r/.hidden" "$r/emptydir" "$r/empty.txt" "$r/bin.dat"
tar -C "$d" --format=ustar --owner=0 --group=0 -cf "$2" grep-3.11; rm -rf "$d"
