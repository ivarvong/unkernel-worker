#!/bin/bash
# SPDX-License-Identifier: MIT
# Regenerate git.diff from an edited copy of pristine git v2.54.1: tools/nativefn/mkdiff.sh <pristine dir> <edited dir>
set -euo pipefail
out=$(cd "$(dirname "$0")" && pwd)/git.diff
a=$(cd "$1" && pwd) b=$(cd "$2" && pwd)
cd "$(dirname "$a")"
{ printf '# SPDX-License-Identifier: GPL-2.0-only\n# A patch to git v2.54.1 (GPL-2.0); regenerate with mkdiff.sh. See README.md, Licence.\n'
diff -ruN -x subprojects -x '*.o' -x '*.orig' "$(basename "$a")" "$b" |
	python3 -c '
import re, sys
for l in sys.stdin:
    if l.startswith("diff "): continue
    m = re.match(r"^(---|\+\+\+) (?:/.*?/)?git-[a-z]+/([^\t]+)\t.*$", l)
    sys.stdout.write("%s %s/%s\n" % (m.group(1), "a" if m.group(1) == "---" else "b", m.group(2)) if m else l)
'; } > "$out" || true
