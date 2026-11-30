cd /data/w/mpl || exit 1
echo x >> README.md; rm -f LICENSE; truncate -s 100 package.json; mv src src2; echo "edits rc=$?"
sudo dd if=/dev/urandom of=/data/junk bs=1M count=40 2>&1 | tail -1; sync; sudo rm /data/junk; echo "junk done"
sudo fstrim -v /data
sudo sh -c 'fallocate -l 256M /data/sw && chmod 600 /data/sw && mkswap /data/sw >/dev/null && swapon /data/sw'; grep -c sw /proc/swaps
node -e 'const a=[];for(let i=0;i<150;i++)a.push(require("crypto").randomFillSync(Buffer.alloc(1<<20)));let s=0;for(const b of a)s+=b[9];console.log("held",a.length,s)'
grep -E "pswpout" /proc/vmstat
sudo swapoff /data/sw; sync
sudo dd if=/dev/urandom of=/dev/wdb bs=4096 seek=1048000 count=500 conv=fsync 2>&1 | tail -1
echo ADV_OK
