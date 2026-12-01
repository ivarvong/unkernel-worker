# A flaky-style test: a background worker process becomes ready after a 200 ms timer; the test allows 1 s.
ms() { awk '{printf "%d", $1 * 1000}' /proc/uptime; }
rm -f /tmp/ready; t0=$(ms)
(env sleep 0.2; touch /tmp/ready) &
while [ ! -f /tmp/ready ]; do
	if [ $(( $(ms) - t0 )) -gt 1000 ]; then echo "FAIL: worker not ready within 1 s ($(( $(ms) - t0 )) ms)"; wait; exit 1; fi
	usleep 50000
done
echo "PASS: ready after $(( $(ms) - t0 )) ms"
