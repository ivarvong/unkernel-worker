W=/data/wp
$W/bin/wp-start.sh >/dev/null 2>&1
php84 -r 'mysqli_report(MYSQLI_REPORT_OFF); for($i=1;$i<=24;$i++){$t=microtime(true);$m=@new mysqli("localhost","wp","wp-bench","wordpress",0,"/run/mysqld/mysqld.sock"); echo "conn $i: ",($m->connect_errno? "ERR ".$m->connect_errno." ".$m->connect_error : "ok"), " ", round((microtime(true)-$t)*1000),"ms\n"; if(!$m->connect_errno) $m->close();}'
mariadb -e "show global status where Variable_name in ('Aborted_connects','Aborted_connects_preauth','Threads_connected','Connections','Aborted_clients','Max_used_connections')"
mariadb -e "show processlist"
ps -o pid,stat,comm | grep -i maria; ls -la /run/mysqld
tail -5 $W/log/mariadb.err
$W/bin/wp-stop.sh >/dev/null 2>&1
