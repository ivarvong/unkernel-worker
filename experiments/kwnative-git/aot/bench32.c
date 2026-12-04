#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
static void puts_(const char*s){write(1,s,strlen(s));}
static void putu(uint64_t v){char b[24];int i=23;b[i]=0;do{b[--i]='0'+v%10;v/=10;}while(v);puts_(b+i);}
static void puth(uint64_t v){char b[17];for(int i=15;i>=0;i--){b[i]="0123456789abcdef"[v&15];v>>=4;}b[16]=0;puts_(b);}
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec+t.tv_nsec*1e-9;}
static void rep(const char*n,uint64_t ck,double t){puts_(n);puts_(" ck=");puth(ck);puts_(" us=");putu((uint64_t)(t*1e6));puts_("\n");}
__attribute__((noinline)) static uint64_t fib(uint64_t n){return n<2?n:fib(n-1)+fib(n-2);}
typedef struct{double x,y,z,vx,vy,vz,m;}B;
__attribute__((noinline)) static uint64_t nbody(int steps){
  B b[5]={{0,0,0,0,0,0,39.47841760435743},{4.84,-1.16,-0.10,0.606,2.81,-0.02,0.037},{8.34,4.12,-0.4,-1.01,1.82,0.008,0.011},{12.89,-15.11,-0.22,1.08,0.868,-0.01,0.0017},{15.37,-25.9,0.179,0.979,0.594,-0.034,0.002}};
  double dt=0.01;
  for(int s=0;s<steps;s++){
    for(int i=0;i<5;i++)for(int j=i+1;j<5;j++){double dx=b[i].x-b[j].x,dy=b[i].y-b[j].y,dz=b[i].z-b[j].z;double d2=dx*dx+dy*dy+dz*dz;double mag=dt/(d2*__builtin_sqrt(d2));
      b[i].vx-=dx*b[j].m*mag;b[i].vy-=dy*b[j].m*mag;b[i].vz-=dz*b[j].m*mag;b[j].vx+=dx*b[i].m*mag;b[j].vy+=dy*b[i].m*mag;b[j].vz+=dz*b[i].m*mag;}
    for(int i=0;i<5;i++){b[i].x+=dt*b[i].vx;b[i].y+=dt*b[i].vy;b[i].z+=dt*b[i].vz;}
  }
  double e=0;for(int i=0;i<5;i++)e+=b[i].x*1e3+b[i].y;
  return (uint64_t)(int64_t)(e*1e6);
}
static uint32_t rng=12345;static uint32_t rnd(void){rng^=rng<<13;rng^=rng>>17;rng^=rng<<5;return rng;}
__attribute__((noinline)) static void qs(int*a,long lo,long hi){while(lo<hi){int p=a[(lo+hi)/2];long i=lo,j=hi;while(i<=j){while(a[i]<p)i++;while(a[j]>p)j--;if(i<=j){int t=a[i];a[i]=a[j];a[j]=t;i++;j--;}}if(j-lo<hi-i){qs(a,lo,j);lo=i;}else{qs(a,i,hi);hi=j;}}}
static const uint32_t K[64]={0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
#define R(x,n) (((x)>>(n))|((x)<<(32-(n))))
__attribute__((noinline)) static void sha_blk(uint32_t*h,const uint8_t*p){uint32_t w[64];for(int i=0;i<16;i++)w[i]=(uint32_t)p[4*i]<<24|p[4*i+1]<<16|p[4*i+2]<<8|p[4*i+3];
 for(int i=16;i<64;i++){uint32_t s0=R(w[i-15],7)^R(w[i-15],18)^(w[i-15]>>3),s1=R(w[i-2],17)^R(w[i-2],19)^(w[i-2]>>10);w[i]=w[i-16]+s0+w[i-7]+s1;}
 uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4],f=h[5],g=h[6],hh=h[7];
 for(int i=0;i<64;i++){uint32_t t1=hh+(R(e,6)^R(e,11)^R(e,25))+((e&f)^(~e&g))+K[i]+w[i];uint32_t t2=(R(a,2)^R(a,13)^R(a,22))+((a&b)^(a&c)^(b&c));hh=g;g=f;f=e;e=d+t1;d=c;c=b;b=a;a=t1+t2;}
 h[0]+=a;h[1]+=b;h[2]+=c;h[3]+=d;h[4]+=e;h[5]+=f;h[6]+=g;h[7]+=hh;}
typedef struct N{struct N*next;uint64_t v;}N;
static int on(int argc,char**argv,const char*k){if(argc<2)return 1;for(int i=1;i<argc;i++)if(!strcmp(argv[i],k))return 1;return 0;}
int main(int argc,char**argv){
  double t;uint64_t ck;
  if(on(argc,argv,"fib")){t=now();ck=fib(36);rep("fib36",ck,now()-t);}
  if(on(argc,argv,"nbody")){t=now();ck=nbody(5000000);rep("nbody5M",ck,now()-t);}
  if(on(argc,argv,"qsort")){long n=2000000;int*a=malloc(n*sizeof(int));for(long i=0;i<n;i++)a[i]=rnd();
  t=now();qs(a,0,n-1);ck=0;for(long i=0;i<n;i++)ck=ck*31+(uint32_t)a[i];rep("qsort2M",ck,now()-t);free(a);}
  if(on(argc,argv,"sha")){size_t sz=8<<20;uint8_t*m=malloc(sz);for(size_t i=0;i<sz;i++)m[i]=(uint8_t)(i*2654435761u>>13);
  uint32_t h[8]={0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19};
  t=now();for(size_t o=0;o<sz;o+=64)sha_blk(h,m+o);rep("sha256_8M",((uint64_t)h[0]<<32)|h[7],now()-t);free(m);}
  if(on(argc,argv,"chase")){long L=1<<19;N*ns=malloc(L*sizeof(N));long*perm=malloc(L*sizeof(long));for(long i=0;i<L;i++)perm[i]=i;
  for(long i=L-1;i>0;i--){long j=rnd()%(i+1);long x=perm[i];perm[i]=perm[j];perm[j]=x;}
  for(long i=0;i<L;i++){ns[perm[i]].next=&ns[perm[(i+1)%L]];ns[perm[i]].v=i;}
  t=now();ck=0;N*p=&ns[perm[0]];for(long k=0;k<10*L;k++){ck+=p->v;p=p->next;}rep("chase5M",ck,now()-t);}
  return 0;}
