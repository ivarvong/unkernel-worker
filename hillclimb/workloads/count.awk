BEGIN { FS = "[ =]" }
$4 == "ERR" { err++ }
{ path[$8]++; n++ }
END {
  print "lines", n, "err", err+0
  for (p in path) print path[p], p
}
