import sys, os, subprocess, socket
print("argv", sys.argv[1:])
try:
    p = "/home/user/q3.txt"; open(p, "w").write("hello disk\n"); print("file", open(p).read().strip(), os.path.getsize(p), sorted(os.listdir("/home/user"))[:5])
except Exception as e: print("file FAIL", repr(e))
try: print("subprocess", subprocess.run(["ls", "/"], capture_output=True).stdout[:40])
except Exception as e: print("subprocess FAIL", repr(e))
try:
    s = socket.create_connection(("example.com", 80), timeout=5); s.sendall(b"HEAD / HTTP/1.0\r\nHost: example.com\r\n\r\n"); print("socket", s.recv(30))
except Exception as e: print("socket FAIL", repr(e))
try: print("stdin", repr(sys.stdin.read()))
except Exception as e: print("stdin FAIL", repr(e))
