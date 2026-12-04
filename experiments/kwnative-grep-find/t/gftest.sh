#!/bin/sh
# gftest.sh GREP FIND TREE.tar WORKDIR: GNU grep and find over the tree, one line per case: name rc bytes sha256-16.
# Recursive output is shown both raw and sorted (LC_ALL=C): traversal follows readdir order, which belongs to the
# filesystem, not the tool, so the bit-exact claim for -r/find is on sorted output; the raw sha is reported too.
G=$1; F=$2; export LC_ALL=C; rm -rf "$4"; mkdir -p "$4"; cd "$4" && tar -xf "$3" && cd grep-3.11 || exit 9
o=../o
c() { n=$1; shift; "$@" > $o 2>&1; rc=$?; printf '%-14s rc=%s B=%s sha=%s\n' "$n" $rc $(wc -c < $o) $(sha256sum < $o | cut -c1-16); }
s() { n=$1; shift; "$@" > $o.u 2>&1; rc=$?; sort $o.u > $o; printf '%-14s rc=%s B=%s sha=%s raw=%s lines=%s\n' "$n" $rc $(wc -c < $o) $(sha256sum < $o | cut -c1-16) $(sha256sum < $o.u | cut -c1-16) $(wc -l < $o); }
s g_rn          $G -rn TODO .
s g_rnE         $G -rnE '(re_search|dfa(comp|exec))[[:space:]]*\(' .
s g_rnF         $G -rnF 'patloc[i - 1].' .
s g_rnF2        $G -rnF -e 'GNU General' -e 'struct dfa' .
s g_rl          $G -rl 'kwset' .
s g_rL          $G -rL 'include' src lib
s g_rc          $G -rc 'static' src lib
s g_rin_inc     $G -rin --include='*.h' 'MB_CUR_MAX' .
s g_rw_excl     $G -rw --exclude-dir=tests 'regex' .
s g_rv_c        $G -rvc 'e' src
c g_v           $G -v '^[[:space:]]*$' src/grep.c
c g_n_ctx       $G -n -C2 'fgrep_to_grep_pattern' src/grep.c
c g_o_i         $G -oi 'pattern[a-z_]*' src/grep.c
c g_c           $G -c 'if' src/dfasearch.c
c g_x           $G -x '}' src/kwsearch.c
c g_bre         $G -n 'a\{2,\}' src/grep.c
c g_backref     $G -nE '([a-z])\1[a-z]*\1' src/grep.c
c g_m_b         $G -m3 -b 'return' src/grep.c
c g_bin         $G main bin.dat
c g_bin_a       $G -a main bin.dat
c g_match       $G -q 'main' src/grep.c
c g_nomatch     $G -q 'zzqqxxnotthere' src/grep.c
c g_nomatch_r   $G -r 'zzqqxxnotthere' src
c g_nofile      $G x /nonexistent
c g_badre       $G -E 'a(' src/grep.c
c g_stdin       sh -c "cat src/grep.c | $G -c static"
s f_name_c      $F . -type f -name '*.c'
s f_size10k     $F . -type f -size +10k
s f_maxd2       $F . -maxdepth 2
s f_nothidden   $F . -not -path '*/.*'
s f_type_d      $F . -type d
s f_empty       $F . -empty
s f_printf      $F . -type f -name '*.[ch]' -printf '%s %d %p\n'
s f_iname_or    $F . \( -iname '*.M4' -o -name 'Makefile*' \) -type f
s f_prune       $F . -path ./tests -prune -o -type f -name '*.sh' -print
s f_mind_newer  $F . -mindepth 2 -type f -newer src/grep.c
s f_exec_grep   $F src -name '*.c' -exec $G -l kwset {} +
s f_exec_semi   $F src -name 'kw*.c' -exec $G -c kwset {} \;
s f_execdir     $F . -name 'kw*.h' -execdir $G -l kwset {} +
c f_exec_miss   $F src -name grep.c -exec /nonexistent/x {} \;
c f_exec_plusrc $F src -name grep.c -exec $G -q zzqqxxnotthere {} +
c f_nopath      $F /nonexistent -name x
