set -e
mkdir -p /data/fx/src /data/fx/tgz /data/proj
cd /data/fx/src
for p in alpha bravo charlie delta echo; do
  mkdir -p $p/lib
  printf '{"name":"%s","version":"1.0.0","main":"lib/index.js","license":"MIT"}\n' $p > $p/package.json
  i=0; while [ $i -lt 40 ]; do
    awk -v p=$p -v i=$i 'BEGIN{for(l=0;l<120;l++) printf "exports.%s_%d_%d = function () { return %d; };\n", p, i, l, l*i}' > $p/lib/m$i.js
    i=$((i+1))
  done
  echo "module.exports = require('./m0.js');" > $p/lib/index.js
  (cd /data/fx/tgz && npm pack /data/fx/src/$p --silent >/dev/null)
done
cd /data/proj
printf '{"name":"proj","version":"1.0.0","private":true,"dependencies":{"alpha":"file:../fx/tgz/alpha-1.0.0.tgz","bravo":"file:../fx/tgz/bravo-1.0.0.tgz","charlie":"file:../fx/tgz/charlie-1.0.0.tgz","delta":"file:../fx/tgz/delta-1.0.0.tgz","echo":"file:../fx/tgz/echo-1.0.0.tgz"}}\n' > package.json
ls -la /data/fx/tgz; sync
