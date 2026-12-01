L=/data/wp/log
echo "== access log: $(wc -l < $L/access.log) requests, by status:"; awk '{print $2}' $L/access.log | sort | uniq -c
echo "== non-200 requests (msec status secs request):"; awk '$2!=200' $L/access.log | head -40
echo "== php.err (tail):"; tail -n 12 $L/php.err 2>/dev/null
echo "== probe: 30 page views with the rule armed"
/data/wp/bin/wp-start.sh >/dev/null 2>&1
php84 -r '$c=stream_context_create(["http"=>["ignore_errors"=>true]]); $bad=0; for($i=1;$i<=30;$i++){$b=file_get_contents("http://127.0.0.1/?p=".(10+$i),false,$c); $s=$http_response_header[0]; if(!str_contains($s," 200")){$bad++; if($bad<=2){echo "view $i: $s\n"; echo preg_replace("/\s+/"," ",trim(strip_tags($b))),"\n";} else echo "view $i: $s\n";}} echo "probe: $bad of 30 failed\n";'
/data/wp/bin/wp-stop.sh >/dev/null 2>&1; echo probe_done
