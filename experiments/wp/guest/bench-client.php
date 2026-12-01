<?php
// SPDX-License-Identifier: MIT
// bench-client.php: the wp-bench load generator and probe. One PHP process, non-blocking sockets
// to nginx on 127.0.0.1:80 (one request per connection, Connection: close), C requests in flight.
// The request sequence is a pure function of --seed and the URL lists written by wp-golden.sh.
// Prints one JSON document (schema in README.md). Run as root (reads /proc, MariaDB via socket).
//
//   php84 bench-client.php --n 200 --warm 20 --conc 1 --seed 1 [--timeout 300] [--lists /data/wp/bench]

$o = getopt('', ['n:', 'warm:', 'conc:', 'seed:', 'timeout:', 'lists:', 'label:', 'meta:', 'skip:', 'hot:']);
$N = (int)($o['n'] ?? 200);
$WARM = (int)($o['warm'] ?? 20);
$C = max(1, (int)($o['conc'] ?? 1));
$SEED = (int)($o['seed'] ?? 1);
$TMO = (float)($o['timeout'] ?? 300);
$L = $o['lists'] ?? '/data/wp/bench';
$LABEL = $o['label'] ?? '';
$SKIP = (int)($o['skip'] ?? 0); // drop the first SKIP requests of the sequence (they ran in an earlier command)
$META = isset($o['meta']) ? json_decode($o['meta'], true) : null;

function lines($f) { return array_values(array_filter(array_map('trim', file($f)), 'strlen')); }
$posts = array_map(fn($l) => explode(' ', $l, 2), lines("$L/posts.txt"));   // "<id> <path>"
$cats = lines("$L/categories.txt");                                          // "<path>"
$words = lines("$L/search.txt");                                             // "<word>"
// --hot K: a hot set, posts and categories limited to the first K of each list (a page-cache hit-rate case).
$HOT = (int)($o['hot'] ?? 0);
if ($HOT > 0) { $posts = array_slice($posts, 0, $HOT); $cats = array_slice($cats, 0, max(1, min(count($cats), intdiv($HOT, 4) ?: 1))); $words = array_slice($words, 0, max(1, intdiv($HOT, 4))); }

// Park-Miller minimal standard PRNG (48271, 2^31-1), the same as seed.php.
$st = 1 + ($SEED * 7919 + 104729) % 2147483646;
function rnd($n) { global $st; $st = ($st * 48271) % 2147483647; return $st % $n; }

// Request mix, percent: home 20, post 40, category 10, search 10, rest 10, comment 10.
$MIX = [['home', 20], ['post', 40], ['category', 10], ['search', 10], ['rest', 10], ['comment', 10]];
function pick() { global $MIX; $r = rnd(100); foreach ($MIX as [$k, $w]) { if ($r < $w) return $k; $r -= $w; } return 'home'; }
function make($i) {
	global $posts, $cats, $words, $SEED;
	$k = pick();
	switch ($k) {
	case 'home': return [$k, 'GET', rnd(4) == 0 ? '/page/' . (2 + rnd(5)) . '/' : '/', null];
	case 'post': return [$k, 'GET', $posts[rnd(count($posts))][1], null];
	case 'category': return [$k, 'GET', $cats[rnd(count($cats))], null];
	case 'search': return [$k, 'GET', '/?s=' . rawurlencode($words[rnd(count($words))]), null];
	case 'rest':
		return rnd(2) == 0
			? [$k, 'GET', '/wp-json/wp/v2/posts?per_page=10&page=' . (1 + rnd(20)), null]
			: [$k, 'GET', '/wp-json/wp/v2/posts/' . $posts[rnd(count($posts))][0], null];
	case 'comment':
		$p = $posts[rnd(count($posts))][0];
		$body = http_build_query(['comment_post_ID' => $p, 'comment_parent' => 0, 'author' => "Bench Reader $i",
			'email' => "reader$i.s$SEED@example.invalid", 'url' => '',
			'comment' => "Benchmark comment $i (seed $SEED) on post $p: the quick brown fox jumps over the lazy dog " . rnd(1000000) . '.',
			'submit' => 'Post Comment']);
		return [$k, 'POST', '/wp-comments-post.php', $body];
	}
}
$reqs = [];
for ($i = 0; $i < $SKIP + $WARM + $N; $i++) $reqs[] = make($i);
$reqs = array_slice($reqs, $SKIP);

// ---- probes ----
function cpu_stat() { $l = explode(' ', preg_replace('/\s+/', ' ', trim(file('/proc/stat')[0]))); return array_map('intval', array_slice($l, 1, 8)); } // user nice system idle iowait irq softirq steal
function vmstat() { $r = []; foreach (file('/proc/vmstat') as $l) { [$k, $v] = explode(' ', trim($l)); $r[$k] = (int)$v; } return $r; }
function meminfo() { $r = []; foreach (file('/proc/meminfo') as $l) if (preg_match('/^(\w+):\s+(\d+)/', $l, $m)) $r[$m[1]] = (int)$m[2]; return $r; }
function diskstats() { $r = []; foreach (file('/proc/diskstats') as $l) { $f = preg_split('/\s+/', trim($l)); if (preg_match('/^wd[a-z]$/', $f[2])) $r[$f[2]] = ['rd_ios' => (int)$f[3], 'rd_sect' => (int)$f[5], 'wr_ios' => (int)$f[7], 'wr_sect' => (int)$f[9], 'io_ms' => (int)$f[12], 'flush_ios' => (int)($f[18] ?? 0)]; } return $r; }
$HZ = 100; // USER_HZ
function proc_cpu() {
	// CPU ticks by service, from /proc/<pid>/stat (utime+stime; children reaped by a parent are in cutime/cstime).
	$r = ['php' => 0, 'mariadb' => 0, 'nginx' => 0, 'client' => 0, 'other' => 0];
	$me = getmypid();
	foreach (glob('/proc/[0-9]*/stat') as $f) {
		$s = @file_get_contents($f); if ($s === false) continue;
		$p = strrpos($s, ')'); $name = substr($s, strpos($s, '(') + 1, $p - strpos($s, '(') - 1);
		$f2 = explode(' ', substr($s, $p + 2)); $t = (int)$f2[11] + (int)$f2[12];
		$pid = (int)$s;
		if ($pid == $me) $k = 'client';
		elseif (str_starts_with($name, 'php-fpm')) $k = 'php';
		elseif (str_starts_with($name, 'mariadbd')) $k = 'mariadb';
		elseif (str_starts_with($name, 'nginx')) $k = 'nginx';
		else $k = 'other';
		$r[$k] += $t;
	}
	return $r;
}
function rss() {
	$r = [];
	foreach (glob('/proc/[0-9]*/status') as $f) {
		$s = @file_get_contents($f); if ($s === false) continue;
		if (!preg_match('/^Name:\s+(\S+)/m', $s, $n) || !preg_match('/^VmRSS:\s+(\d+)/m', $s, $m)) continue;
		$k = str_starts_with($n[1], 'php-fpm') ? 'php' : (str_starts_with($n[1], 'mariadbd') ? 'mariadb' : (str_starts_with($n[1], 'nginx') ? 'nginx' : null));
		if ($k) $r[$k] = ($r[$k] ?? 0) + (int)$m[1];
	}
	return array_map(fn($k) => round($k / 1024, 1), $r);
}
$db = null;
function dbstatus() {
	global $db;
	if (!$db) { $db = @new mysqli('localhost', 'root', '', '', 0, '/run/mysqld/mysqld.sock'); if ($db->connect_errno) { $db = null; return []; } }
	$r = [];
	$q = $db->query("SHOW GLOBAL STATUS WHERE Variable_name IN ('Questions','Com_select','Com_insert','Com_update','Com_delete','Innodb_rows_read','Innodb_rows_inserted','Innodb_rows_updated','Innodb_rows_deleted','Innodb_data_written','Innodb_data_writes','Innodb_data_reads','Innodb_os_log_written','Innodb_buffer_pool_reads','Innodb_buffer_pool_read_requests','Innodb_pages_written','Innodb_data_fsyncs','Created_tmp_disk_tables','Created_tmp_tables','Handler_write','Handler_update','Handler_delete')");
	while ($row = $q->fetch_row()) $r[$row[0]] = (int)$row[1];
	return $r;
}
function dbsize() {
	global $db; dbstatus(); if (!$db) return null;
	$row = $db->query("SELECT ROUND(SUM(data_length+index_length)/1048576,2), SUM(table_rows) FROM information_schema.tables WHERE table_schema='wordpress'")->fetch_row();
	$c = $db->query("SELECT (SELECT COUNT(*) FROM wordpress.wp_posts), (SELECT COUNT(*) FROM wordpress.wp_comments)")->fetch_row();
	return ['mb' => (float)$row[0], 'tableRowsEst' => (int)$row[1], 'posts' => (int)$c[0], 'comments' => (int)$c[1]];
}
function delta($a, $b) { $r = []; foreach ($b as $k => $v) if (is_int($v)) $r[$k] = $v - ($a[$k] ?? 0); return $r; }
function ticks_ms($t) { global $HZ; return $t * 1000 / $HZ; }

// ---- the engine ----
function run_phase($list, $C, $TMO) {
	$res = []; $next = 0; $live = []; $memSamples = []; $lastSample = 0;
	$t0 = hrtime(true);
	while ($next < count($list) || $live) {
		while (count($live) < $C && $next < count($list)) {
			[$k, $m, $path, $body] = $list[$next];
			$t = hrtime(true);
			$s = @stream_socket_client('tcp://127.0.0.1:80', $en, $es, $TMO, STREAM_CLIENT_CONNECT);
			$req = "$m $path HTTP/1.1\r\nHost: localhost\r\nUser-Agent: wp-bench\r\nConnection: close\r\n";
			if ($body !== null) $req .= "Content-Type: application/x-www-form-urlencoded\r\nContent-Length: " . strlen($body) . "\r\n";
			$req .= "\r\n" . ($body ?? '');
			if (!$s) { $res[] = [$k, 0, 0, (hrtime(true) - $t) / 1e6]; $next++; continue; }
			stream_set_blocking($s, true); fwrite($s, $req); stream_set_blocking($s, false);
			$live[(int)$s] = ['s' => $s, 'k' => $k, 't' => $t, 'buf' => ''];
			$next++;
		}
		if (!$live) break;
		$r = array_map(fn($x) => $x['s'], $live); $w = null; $e = null;
		$n = stream_select($r, $w, $e, 1, 0);
		$now = hrtime(true);
		if ($n) foreach ($r as $s) {
			$id = (int)$s; $chunk = fread($s, 65536);
			if ($chunk !== '' && $chunk !== false) { $live[$id]['buf'] .= $chunk; if (!feof($s)) continue; }
			if (!feof($s) && $chunk === '') continue;
			$x = $live[$id]; fclose($s); unset($live[$id]);
			$code = preg_match('#^HTTP/1\.[01] (\d{3})#', $x['buf'], $mm) ? (int)$mm[1] : 0;
			$xc = preg_match('/\r\nX-Cache: (\w+)/i', substr($x['buf'], 0, 4096), $xm) ? $xm[1] : '-';
			$res[] = [$x['k'], $code, strlen($x['buf']), (hrtime(true) - $x['t']) / 1e6, $xc];
		}
		foreach ($live as $id => $x) if (($now - $x['t']) / 1e9 > $GLOBALS['TMO']) { fclose($x['s']); unset($live[$id]); $res[] = [$x['k'], -1, strlen($x['buf']), ($now - $x['t']) / 1e6]; }
		if ($now - $lastSample > 1e9) { $lastSample = $now; $mi = meminfo(); $memSamples[] = [$mi['MemAvailable'], $mi['SwapTotal'] - $mi['SwapFree']]; }
	}
	return [$res, (hrtime(true) - $t0) / 1e9, $memSamples];
}
function ok($k, $code) { return $k === 'comment' ? ($code == 302 || $code == 200) : $code == 200; }
function pct($a, $p) { if (!$a) return null; $i = (int)ceil($p / 100 * count($a)) - 1; return round($a[max(0, min(count($a) - 1, $i))], 1); }
function summarize($res, $secs) {
	$lat = []; $by = []; $err = 0; $codes = []; $bc = []; $cache = [];
	foreach ($res as $row) { [$k, $code, $bytes, $ms] = $row; $xc = $row[4] ?? '-'; $cache[$xc][] = $ms;
		$lat[] = $ms; $by[$k][] = $ms; $codes["$code"] = ($codes["$code"] ?? 0) + 1; $bc[$k]["$code"] = ($bc[$k]["$code"] ?? 0) + 1;
		if (!ok($k, $code)) $err++;
	}
	sort($lat);
	$o = ['requests' => count($res), 'seconds' => round($secs, 3), 'rps' => round(count($res) / max($secs, 1e-9), 3), 'errors' => $err, 'codes' => $codes,
		'latencyMs' => ['mean' => $lat ? round(array_sum($lat) / count($lat), 1) : null, 'p50' => pct($lat, 50), 'p95' => pct($lat, 95), 'p99' => pct($lat, 99), 'max' => $lat ? round(end($lat), 1) : null]];
	foreach ($cache as $c => $a) { if ($c === '-') continue; sort($a); $o['pageCache'][$c] = ['n' => count($a), 'p50' => pct($a, 50), 'p95' => pct($a, 95)]; }
	foreach ($by as $k => $a) { sort($a); $o['byType'][$k] = ['codes' => $bc[$k], 'n' => count($a), 'p50' => pct($a, 50), 'p95' => pct($a, 95), 'mean' => round(array_sum($a) / count($a), 1)]; }
	return $o;
}

$out = ['bench' => 'wp-bench', 'version' => 1, 'label' => $LABEL, 'params' => ['n' => $N, 'warm' => $WARM, 'skip' => $SKIP, 'hot' => $HOT, 'conc' => $C, 'seed' => $SEED, 'mix' => array_column($MIX, 1, 0)]];
$mi = meminfo();
if ($META) $out['run'] = $META;
$out['guest'] = ['memTotalMiB' => round($mi['MemTotal'] / 1024, 1), 'swapTotalMiB' => round($mi['SwapTotal'] / 1024, 1),
	'zswap' => trim(@file_get_contents('/sys/module/zswap/parameters/enabled') ?: 'n/a'), 'nproc' => (int)trim(shell_exec('nproc'))];

// Warm-up (not measured): compiles WordPress into OPcache, fills the buffer pool.
[$wres, $wsecs] = run_phase(array_slice($reqs, 0, $WARM), $C, $TMO);
$out['warmup'] = summarize($wres, $wsecs);
unset($out['warmup']['byType']);

// Measured phase.
$c0 = cpu_stat(); $v0 = vmstat(); $d0 = diskstats(); $p0 = proc_cpu(); $s0 = dbstatus(); $ru0 = getrusage();
[$res, $secs, $mem] = run_phase(array_slice($reqs, $WARM), $C, $TMO);
$c1 = cpu_stat(); $v1 = vmstat(); $d1 = diskstats(); $p1 = proc_cpu(); $s1 = dbstatus(); $ru1 = getrusage();
$out['measured'] = summarize($res, $secs);

$n = max(1, count($res));
$cd = array_map(fn($a, $b) => $b - $a, $c0, $c1);
$tot = max(1, array_sum($cd));
$out['cpu'] = ['note' => 'whole guest, /proc/stat, percent of measured wall', 'userPct' => round(100 * ($cd[0] + $cd[1]) / $tot, 1), 'systemPct' => round(100 * ($cd[2] + $cd[5] + $cd[6]) / $tot, 1),
	'iowaitPct' => round(100 * $cd[4] / $tot, 1), 'idlePct' => round(100 * $cd[3] / $tot, 1)];
$pd = delta($p0, $p1);
$clientMs = (($ru1['ru_utime.tv_sec'] - $ru0['ru_utime.tv_sec']) * 1e3 + ($ru1['ru_utime.tv_usec'] - $ru0['ru_utime.tv_usec']) / 1e3)
	+ (($ru1['ru_stime.tv_sec'] - $ru0['ru_stime.tv_sec']) * 1e3 + ($ru1['ru_stime.tv_usec'] - $ru0['ru_stime.tv_usec']) / 1e3);
$out['perRequestMs'] = ['note' => 'CPU time by process group per measured request (utime+stime), and wall', 'wall' => round($secs * 1e3 / $n, 1),
	'php' => round(ticks_ms($pd['php']) / $n, 1), 'mariadb' => round(ticks_ms($pd['mariadb']) / $n, 1), 'nginx' => round(ticks_ms($pd['nginx']) / $n, 1),
	'client' => round($clientMs / $n, 1), 'other' => round(ticks_ms($pd['other']) / $n, 1), 'iowait' => round(ticks_ms($cd[4]) / $n, 1), 'idle' => round(ticks_ms($cd[3]) / $n, 1)];
$out['clientOverheadPct'] = round(100 * $clientMs / max(1, ticks_ms($tot - $cd[3] - $cd[4])), 2);
$vd = delta($v0, $v1);
$out['swap'] = ['pswpin' => $vd['pswpin'] ?? 0, 'pswpout' => $vd['pswpout'] ?? 0, 'zswpin' => $vd['zswpin'] ?? null, 'zswpout' => $vd['zswpout'] ?? null, 'zswpwb' => $vd['zswpwb'] ?? null,
	'pgmajfault' => $vd['pgmajfault'] ?? 0, 'peakSwapUsedMiB' => $mem ? round(max(array_column($mem, 1)) / 1024, 1) : null];
$mi = meminfo();
$out['memory'] = ['minAvailableMiB' => $mem ? round(min(array_column($mem, 0)) / 1024, 1) : round($mi['MemAvailable'] / 1024, 1),
	'endAvailableMiB' => round($mi['MemAvailable'] / 1024, 1), 'endSwapUsedMiB' => round(($mi['SwapTotal'] - $mi['SwapFree']) / 1024, 1), 'rssMiB' => rss()];
$dd = [];
foreach ($d1 as $dev => $x) $dd[$dev] = delta($d0[$dev] ?? [], $x);
$out['disk'] = $dd;
$sd = delta($s0, $s1);
$out['db'] = ['status' => $sd, 'queriesPerReq' => round(($sd['Questions'] ?? 0) / $n, 1), 'selectsPerReq' => round(($sd['Com_select'] ?? 0) / $n, 1), 'writeStatementsPer100' => round(100 * (($sd['Com_insert'] ?? 0) + ($sd['Com_update'] ?? 0) + ($sd['Com_delete'] ?? 0)) / $n, 1),
	'handlerRowWritesPer100' => round(100 * (($sd['Handler_write'] ?? 0) + ($sd['Handler_update'] ?? 0) + ($sd['Handler_delete'] ?? 0)) / $n, 1),
	'size' => dbsize()];
echo json_encode($out, JSON_UNESCAPED_SLASHES), "\n";
