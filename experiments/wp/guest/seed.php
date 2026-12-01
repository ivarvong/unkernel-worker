<?php
// SPDX-License-Identifier: MIT
// seed.php: deterministic WordPress content for wp-bench. Run with wp-cli:
//   wp --allow-root eval-file seed.php <posts> <seed> <out-dir>
// Every title, body, date, author, category, tag and comment is a pure function of <seed>
// (own 64-bit LCG, not mt_rand). Inserts go through wp_insert_post / wp_insert_comment with term
// counting deferred. Writes the URL lists wp-bench reads into <out-dir>.
$POSTS = (int)($args[0] ?? 1000);
$SEED = (int)($args[1] ?? 1);
$OUT = $args[2] ?? '/data/wp/bench';

// eval-file runs this inside a method, so shared state lives in $GLOBALS explicitly.
// Park-Miller minimal standard PRNG (48271, 2^31-1): integer-only, no overflow on 64-bit PHP.
$GLOBALS['wpb_st'] = 1 + ($SEED * 7919) % 2147483646;
function rnd($n) { $GLOBALS['wpb_st'] = ($GLOBALS['wpb_st'] * 48271) % 2147483647; return $GLOBALS['wpb_st'] % $n; }

$V = explode(' ', 'alpha amber anchor april arbor atlas autumn badge bamboo banner basin beacon bench birch blossom border bounty breeze bridge bronze brook cabin cactus canal candle canyon carbon castle cedar chalk channel chapter cherry circuit citrus cliff clover cobalt comet copper coral cotton crater crystal current cypress dawn delta desert dune eagle echo ember engine falcon feather fern ferry field flint forest fossil fountain galaxy garden garnet glacier granite grove harbor harvest hazel heron horizon island ivory jasmine jungle kernel lagoon lantern lattice lemon lichen lotus lumen magnet maple marble meadow mesa meteor mineral mirror mist monsoon mosaic nebula needle nickel oasis ocean olive onyx orbit orchid paddle palm pebble pepper pillar pine planet plaza pollen prairie prism pulse quartz quill radar rain raven reef ridge river rocket saddle saffron salt sapphire satellite scarlet shadow shell signal silver slate spruce stone summit sunset swallow thistle thunder timber topaz tower trail tulip tundra valley velvet vertex violet walnut willow window winter wizard zenith zephyr');
$NV = count($V);
$GLOBALS['wpb_V'] = $V; $GLOBALS['wpb_NV'] = $NV;
function words($n) { $V = $GLOBALS['wpb_V']; $NV = $GLOBALS['wpb_NV']; $w = []; for ($i = 0; $i < $n; $i++) $w[] = $V[rnd($NV)]; return $w; }
function sentence() { $w = words(6 + rnd(10)); $w[0] = ucfirst($w[0]); return implode(' ', $w) . '.'; }
function para() { $s = []; $n = 3 + rnd(4); for ($i = 0; $i < $n; $i++) $s[] = sentence(); return implode(' ', $s); }

wp_defer_term_counting(true);
wp_defer_comment_counting(true);
wp_suspend_cache_invalidation(true);
remove_all_actions('do_pings');
add_filter('pre_option_ping_sites', '__return_empty_string');

// Authors and terms.
$authors = [];
for ($a = 1; $a <= 5; $a++) {
	$login = "author$a";
	$u = get_user_by('login', $login);
	$authors[] = $u ? $u->ID : wp_insert_user(['user_login' => $login, 'user_pass' => "bench-$login", 'user_email' => "$login@example.invalid",
		'display_name' => ucfirst($V[($a * 37) % $NV]) . ' ' . ucfirst($V[($a * 53) % $NV]), 'role' => 'author']);
}
$cats = [];
for ($c = 0; $c < 12; $c++) { $name = ucfirst($V[($c * 11 + 3) % $NV]) . ' ' . ucfirst($V[($c * 17 + 5) % $NV]); $t = term_exists($name, 'category') ?: wp_insert_term($name, 'category'); $cats[] = (int)$t['term_id']; }
$tags = [];
for ($t = 0; $t < 30; $t++) $tags[] = $V[($t * 7 + 1) % $NV];

$t0 = microtime(true);
$base = strtotime('2024-01-01 08:00:00 UTC');
$ids = [];
for ($i = 0; $i < $POSTS; $i++) {
	$title = implode(' ', array_map('ucfirst', words(3 + rnd(4))));
	$body = '';
	$np = 3 + rnd(5);
	for ($p = 0; $p < $np; $p++) $body .= "<!-- wp:paragraph -->\n<p>" . para() . "</p>\n<!-- /wp:paragraph -->\n\n";
	$date = gmdate('Y-m-d H:i:s', $base + $i * 61200 + rnd(3600));
	$pc = [$cats[rnd(12)]]; if (rnd(3) == 0) $pc[] = $cats[rnd(12)];
	$pt = []; $ntag = rnd(4); for ($k = 0; $k < $ntag; $k++) $pt[] = $tags[rnd(30)];
	$id = wp_insert_post(['post_title' => $title, 'post_content' => $body, 'post_excerpt' => '', 'post_status' => 'publish', 'post_type' => 'post',
		'post_author' => $authors[rnd(5)], 'post_date' => $date, 'post_date_gmt' => $date, 'post_category' => array_values(array_unique($pc)),
		'tags_input' => array_values(array_unique($pt)), 'comment_status' => 'open', 'ping_status' => 'closed'], true);
	if (is_wp_error($id)) { fwrite(STDERR, "post $i: " . $id->get_error_message() . "\n"); exit(1); }
	$ids[] = $id;
	// Comments: 0-6 per post (mean 3), a quarter of them replies, all approved.
	$nc = rnd(7); $prev = [];
	for ($k = 0; $k < $nc; $k++) {
		$who = $V[rnd($NV)] . ' ' . $V[rnd($NV)];
		$cid = wp_insert_comment(['comment_post_ID' => $id, 'comment_author' => ucwords($who), 'comment_author_email' => str_replace(' ', '.', $who) . '@example.invalid',
			'comment_author_url' => '', 'comment_content' => para(), 'comment_approved' => 1, 'comment_parent' => ($prev && rnd(4) == 0) ? $prev[rnd(count($prev))] : 0,
			'comment_date' => gmdate('Y-m-d H:i:s', $base + $i * 61200 + 3600 + $k * 1800), 'comment_date_gmt' => gmdate('Y-m-d H:i:s', $base + $i * 61200 + 3600 + $k * 1800),
			'comment_author_IP' => '127.0.0.1', 'comment_agent' => 'seed']);
		$prev[] = $cid;
	}
	if (($i + 1) % 100 == 0) fwrite(STDERR, sprintf("seed: %d posts, %.1f s\n", $i + 1, microtime(true) - $t0));
}
foreach (['About', 'Contact'] as $k => $title)
	if (!get_page_by_path(strtolower($title))) wp_insert_post(['post_title' => $title, 'post_name' => strtolower($title), 'post_content' => "<!-- wp:paragraph -->\n<p>" . para() . "</p>\n<!-- /wp:paragraph -->", 'post_status' => 'publish', 'post_type' => 'page', 'post_author' => 1, 'post_date' => '2024-01-01 00:00:00']);

wp_suspend_cache_invalidation(false);
wp_defer_term_counting(false);
wp_defer_comment_counting(false);
foreach ($ids as $id) wp_update_comment_count_now($id);

// URL lists for wp-bench: "<id> <path>" per post, category archive paths, search words.
@mkdir($OUT, 0755, true);
$home = home_url();
$f = fopen("$OUT/posts.txt", 'w'); foreach ($ids as $id) fwrite($f, $id . ' ' . substr(get_permalink($id), strlen($home)) . "\n"); fclose($f);
$f = fopen("$OUT/categories.txt", 'w'); foreach ($cats as $c) fwrite($f, substr(get_category_link($c), strlen($home)) . "\n"); fclose($f);
$f = fopen("$OUT/search.txt", 'w'); for ($k = 0; $k < 20; $k++) fwrite($f, $V[($k * 29 + 13) % $NV] . "\n"); fclose($f);
fwrite(STDERR, sprintf("seed: done, %d posts in %.1f s\n", count($ids), microtime(true) - $t0));
