D=/data/kf
drop() { sync; echo 3 > /proc/sys/vm/drop_caches; }
mark() { cat $D/$1 2>/dev/null; }   # an openat the host's marker rule logs (its instruction count)
echo "== 1. one read request of a.bin fails once"
drop; mark M1; md5sum -c $D/a.md5; echo "rc=$?"
echo "== 2. every read request of a.bin fails"
drop; mark M2; cat $D/a.bin > /dev/null; echo "rc=$?"; md5sum -c $D/a.md5; echo "rc=$?"
echo "== 3. every read request of the disk fails (the device is gone for reads)"
drop; mark M3; stat -c '%n %s' $D/etcs/passwd; echo "rc=$?"; ls $D/etcs | wc -l; echo "rc=$?"; cat $D/etcs/group >/dev/null; echo "rc=$?"
echo "== 4. writes"; echo x > $D/after; echo "rc=$?"; sync; echo "sync rc=$?"
echo "== kernel log"; dmesg | grep -v drop_caches
echo "== mount"; grep " /data " /proc/mounts
