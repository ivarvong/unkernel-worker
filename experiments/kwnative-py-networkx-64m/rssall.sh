#!/bin/sh
# in container: each wave-7 shard as its own pytest process, per-test maxrss to /w/o/rss-<i>.tsv
cd /r/spnx/networkx
for i in $(seq 0 31); do
  python3 -c "import json;print('\n'.join(json.load(open('/w/shards32.json'))[$i]))" > /w/tmp/a$i
  RSSLOG=/w/o/rss-$i.tsv PYTHONPATH=/r/spnx:/w PYTEST_PLUGINS=rssplug xargs python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules < /w/tmp/a$i | tail -1
done
