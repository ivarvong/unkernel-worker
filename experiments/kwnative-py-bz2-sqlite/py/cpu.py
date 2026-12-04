import time, sys, hashlib
T0 = time.perf_counter()
res = {}
def timed(name, f):
    t = time.perf_counter(); v = f(); res[name] = (time.perf_counter() - t, v)
def pystone(n=200000):
    a = [0]*51; s = 0; x = 1
    for i in range(n):
        x = (x * 1103515245 + 12345) & 0x7fffffff
        a[i % 51] = x & 255
        if a[i % 51] > 128: s += a[(i*7) % 51]
        else: s -= 1
        s ^= i
    return s
def fib(n): return n if n < 2 else fib(n-1) + fib(n-2)
def nbody(steps=50000):
    import math
    PI = 3.14159265358979323; SM = 4*PI*PI; DP = 365.24
    b = [[0,0,0,0,0,0,SM],
      [4.84143144246472090e+00,-1.16032004402742839e+00,-1.03622044471123109e-01,1.66007664274403694e-03*DP,7.69901118419740425e-03*DP,-6.90460016972063023e-05*DP,9.54791938424326609e-04*SM],
      [8.34336671824457987e+00,4.12479856412430479e+00,-4.03523417114321381e-01,-2.76742510726862411e-03*DP,4.99852801234917238e-03*DP,2.30417297573763929e-05*DP,2.85885980666130812e-04*SM],
      [1.28943695621391310e+01,-1.51111514016986312e+01,-2.23307578892655734e-01,2.96460137564761618e-03*DP,2.37847173959480950e-03*DP,-2.96589568540237556e-05*DP,4.36624404335156298e-05*SM],
      [1.53796971148509165e+01,-2.59193146099879641e+01,1.79258772950371181e-01,2.68067772490389322e-03*DP,1.62824170038242295e-03*DP,-9.51592254519715870e-05*DP,5.15138902046611451e-05*SM]]
    px=py=pz=0.0
    for x in b: px+=x[3]*x[6]; py+=x[4]*x[6]; pz+=x[5]*x[6]
    b[0][3]=-px/SM; b[0][4]=-py/SM; b[0][5]=-pz/SM
    pairs=[(b[i],b[j]) for i in range(5) for j in range(i+1,5)]
    dt=0.01
    for _ in range(steps):
        for (b1,b2) in pairs:
            dx=b1[0]-b2[0]; dy=b1[1]-b2[1]; dz=b1[2]-b2[2]
            mag=dt*((dx*dx+dy*dy+dz*dz)**-1.5)
            m1=b1[6]*mag; m2=b2[6]*mag
            b1[3]-=dx*m2; b1[4]-=dy*m2; b1[5]-=dz*m2
            b2[3]+=dx*m1; b2[4]+=dy*m1; b2[5]+=dz*m1
        for x in b: x[0]+=dt*x[3]; x[1]+=dt*x[4]; x[2]+=dt*x[5]
    e=0.0
    for i in range(5):
        e+=0.5*b[i][6]*(b[i][3]**2+b[i][4]**2+b[i][5]**2)
        for j in range(i+1,5):
            d=((b[i][0]-b[j][0])**2+(b[i][1]-b[j][1])**2+(b[i][2]-b[j][2])**2)**0.5
            e-=b[i][6]*b[j][6]/d
    return "%.9f" % e
def churn(n=200000):
    d = {}; l = []
    for i in range(n):
        k = "k%d" % (i % 5000)
        d[k] = d.get(k, 0) + i
        l.append(k[::-1] + str(i))
        if len(l) > 1000: l = sorted(l)[500:]
    return sum(d.values()) + len("".join(l))
timed("pystone", pystone); timed("fib27", lambda: fib(27)); timed("nbody50k", nbody); timed("churn", churn)
total = time.perf_counter() - T0
h = hashlib.sha256(repr([res[k][1] for k in sorted(res)]).encode()).hexdigest()[:12]
print("CPU", " ".join("%s=%.3f" % (k, res[k][0]) for k in ["pystone","fib27","nbody50k","churn"]), "in=%.3f" % total, "sum=" + h)
