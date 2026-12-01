<?php
// SPDX-License-Identifier: MIT
// object-cache-apcu.php: a minimal persistent WordPress object cache in APCu, for wp-bench
// (wp-start.sh WP_OBJCACHE=apcu installs it as wp-content/object-cache.php). Values persist across
// requests in APCu shared memory (one php-fpm pool, so all workers share it). Non-persistent groups
// and anything set during a request also live in a per-request array. wp-includes/cache-compat.php
// supplies the *_multiple, flush_runtime and flush_group functions this file does not define.

// Without APCu, use WordPress's own non-persistent cache instead of failing.
if (!function_exists('apcu_fetch') || !apcu_enabled()) { require_once ABSPATH . WPINC . '/cache.php'; return; }

class WPB_Object_Cache {
	private $local = [];
	private $global_groups = [];
	private $np_groups = [];
	private $prefix;
	private $blog = '';
	public $cache_hits = 0, $cache_misses = 0;

	public function __construct() {
		global $table_prefix;
		$this->prefix = 'wpb:' . (defined('WP_CACHE_KEY_SALT') ? WP_CACHE_KEY_SALT : '') . ($table_prefix ?? 'wp_') . ':';
		$this->blog = is_multisite() ? get_current_blog_id() . ':' : '';
	}
	private function k($key, $group) {
		$group = $group === '' ? 'default' : $group;
		$b = isset($this->global_groups[$group]) ? '' : $this->blog;
		return $this->prefix . $b . $group . ':' . $key;
	}
	private function persistent($group) { return !isset($this->np_groups[$group === '' ? 'default' : $group]); }
	public function add_global_groups($g) { foreach ((array)$g as $x) $this->global_groups[$x] = true; }
	public function add_non_persistent_groups($g) { foreach ((array)$g as $x) $this->np_groups[$x] = true; }
	public function switch_to_blog($id) { $this->blog = is_multisite() ? (int)$id . ':' : ''; }

	public function get($key, $group = 'default', $force = false, &$found = null) {
		$k = $this->k($key, $group);
		if (!$force && array_key_exists($k, $this->local)) { $found = true; $this->cache_hits++; $v = $this->local[$k]; return is_object($v) ? clone $v : $v; }
		if ($this->persistent($group)) {
			$v = apcu_fetch($k, $ok);
			if ($ok) { $found = true; $this->cache_hits++; $this->local[$k] = $v; return is_object($v) ? clone $v : $v; }
		}
		$found = false; $this->cache_misses++;
		return false;
	}
	public function set($key, $data, $group = 'default', $expire = 0) {
		$k = $this->k($key, $group);
		if (is_object($data)) $data = clone $data;
		$this->local[$k] = $data;
		if ($this->persistent($group)) apcu_store($k, $data, max(0, (int)$expire));
		return true;
	}
	public function add($key, $data, $group = 'default', $expire = 0) {
		if (wp_suspend_cache_addition()) return false;
		$this->get($key, $group, false, $found);
		return $found ? false : $this->set($key, $data, $group, $expire);
	}
	public function replace($key, $data, $group = 'default', $expire = 0) {
		$this->get($key, $group, false, $found);
		return $found ? $this->set($key, $data, $group, $expire) : false;
	}
	public function delete($key, $group = 'default') {
		$k = $this->k($key, $group);
		unset($this->local[$k]);
		if ($this->persistent($group)) apcu_delete($k);
		return true;
	}
	public function incr($key, $n = 1, $group = 'default') {
		$v = $this->get($key, $group, false, $found);
		if (!$found) return false;
		$v = max(0, (is_numeric($v) ? (int)$v : 0) + (int)$n);
		$this->set($key, $v, $group);
		return $v;
	}
	public function decr($key, $n = 1, $group = 'default') { return $this->incr($key, -(int)$n, $group); }
	public function flush() { $this->local = []; apcu_clear_cache(); return true; }
	public function flush_runtime() { $this->local = []; return true; }
	public function flush_group($group) { // APCu cannot list cheaply by prefix: drop the runtime copies and the group's keys by iterator.
		$p = $this->k('', $group);
		foreach (array_keys($this->local) as $k) if (str_starts_with($k, $p)) unset($this->local[$k]);
		if (class_exists('APCUIterator')) apcu_delete(new APCUIterator('/^' . preg_quote($p, '/') . '/'));
		return true;
	}
	public function stats() { echo "<p>APCu object cache: {$this->cache_hits} hits, {$this->cache_misses} misses</p>"; }
}

function wp_cache_init() { $GLOBALS['wp_object_cache'] = new WPB_Object_Cache(); }
function wp_cache_add($key, $data, $group = '', $expire = 0) { return $GLOBALS['wp_object_cache']->add($key, $data, $group, $expire); }
function wp_cache_set($key, $data, $group = '', $expire = 0) { return $GLOBALS['wp_object_cache']->set($key, $data, $group, $expire); }
function wp_cache_replace($key, $data, $group = '', $expire = 0) { return $GLOBALS['wp_object_cache']->replace($key, $data, $group, $expire); }
function wp_cache_get($key, $group = '', $force = false, &$found = null) { return $GLOBALS['wp_object_cache']->get($key, $group, $force, $found); }
function wp_cache_delete($key, $group = '') { return $GLOBALS['wp_object_cache']->delete($key, $group); }
function wp_cache_incr($key, $offset = 1, $group = '') { return $GLOBALS['wp_object_cache']->incr($key, $offset, $group); }
function wp_cache_decr($key, $offset = 1, $group = '') { return $GLOBALS['wp_object_cache']->decr($key, $offset, $group); }
function wp_cache_flush() { return $GLOBALS['wp_object_cache']->flush(); }
function wp_cache_flush_runtime() { return $GLOBALS['wp_object_cache']->flush_runtime(); }
function wp_cache_flush_group($group) { return $GLOBALS['wp_object_cache']->flush_group($group); }
function wp_cache_supports($feature) { return in_array($feature, ['flush_runtime', 'flush_group'], true); }
function wp_cache_close() { return true; }
function wp_cache_add_global_groups($groups) { $GLOBALS['wp_object_cache']->add_global_groups($groups); }
function wp_cache_add_non_persistent_groups($groups) { $GLOBALS['wp_object_cache']->add_non_persistent_groups($groups); }
function wp_cache_switch_to_blog($blog_id) { $GLOBALS['wp_object_cache']->switch_to_blog($blog_id); }
function wp_cache_reset() { $GLOBALS['wp_object_cache']->flush_runtime(); }
