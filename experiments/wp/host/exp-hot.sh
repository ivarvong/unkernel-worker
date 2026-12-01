#!/bin/bash
# Third batch: hot-set page-cache runs (20 posts, 5 categories, 5 search words), after exp-more.sh.
S=$S/wp
export TOKEN_FILE=$S/cf-worker/dev-local/.dev.vars
E=$S/host/exp.sh; G=wp-7.1.5-p1000-s1; O=$S/runs/perf
while kill -0 $(cat $S/perf2.pid) 2>/dev/null; do sleep 5; done
HOT=20 $E $G $O base-hot20
HOT=20 $E $G $O pagecache-hot20 WP_PAGECACHE=1 WP_PAGECACHE_TTL=300s
echo HOT_DONE
