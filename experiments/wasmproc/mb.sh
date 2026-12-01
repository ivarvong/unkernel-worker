php84 -r '$t=hrtime(true); for($i=0;$i<20000;$i++) { clearstatcache(); file_exists("/etc/passwd"); } printf("stat %.2f us/call\n", (hrtime(true)-$t)/20000/1000);'
php84 -r '$t=hrtime(true); for($i=0;$i<20000;$i++) getmypid(); $f=fopen("/dev/null","w"); $t=hrtime(true); for($i=0;$i<20000;$i++) fwrite($f,"x"); fflush($f); printf("write %.2f us/call\n", (hrtime(true)-$t)/20000/1000);'
php84 -r '$t=hrtime(true); $x=0; for($i=0;$i<3000000;$i++) $x+=$i*$i%7; printf("loop %.1f ms\n", (hrtime(true)-$t)/1e6);'
