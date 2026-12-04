import socket, select, threading
s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); p=s.getsockname()[1]
c=socket.create_connection(("127.0.0.1",p)); a,_=s.accept(); c.sendall(b"hi"); print("recv",a.recv(2))
print("epoll", hasattr(select,"epoll")); t=threading.Thread(target=lambda:print("thread ok")); t.start(); t.join()
