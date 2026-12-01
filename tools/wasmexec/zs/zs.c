// zs FILE MIB: per 1 MiB chunk: sha256 update, deflate (level 6), inflate back, compare. Prints sha256, total deflated bytes, phase ms.
// -DHOSTIMP: sha256 and zlib are wasm imports ("kwhost") served by the host's node:crypto / node:zlib. Else: software (zlib 1.3.1, C sha256).
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
#ifdef HOSTIMP
#define IMP(n) __attribute__((import_module("kwhost"), import_name(n)))
IMP("sha_new") int h_sha_new(void);
IMP("sha_update") void h_sha_update(int h, const void *p, uint32_t n);
IMP("sha_final") void h_sha_final(int h, void *out32);
IMP("deflate") int32_t h_deflate(const void *src, uint32_t n, void *dst, uint32_t cap, int level);
IMP("inflate") int32_t h_inflate(const void *src, uint32_t n, void *dst, uint32_t cap);
#else
#include "zlib.h"
typedef struct { uint32_t s[8]; uint64_t n; uint8_t b[64]; uint32_t bl; } sha;
static const uint32_t K[64] = {0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2};
#define R(x,n) (((x)>>(n))|((x)<<(32-(n))))
static void blk(sha *c, const uint8_t *p) { uint32_t w[64], a,b,d,e,f,g,h,cc,t1,t2; for (int i=0;i<16;i++) w[i]=(uint32_t)p[4*i]<<24|p[4*i+1]<<16|p[4*i+2]<<8|p[4*i+3];
 for (int i=16;i<64;i++) w[i]=w[i-16]+(R(w[i-15],7)^R(w[i-15],18)^(w[i-15]>>3))+w[i-7]+(R(w[i-2],17)^R(w[i-2],19)^(w[i-2]>>10));
 a=c->s[0];b=c->s[1];cc=c->s[2];d=c->s[3];e=c->s[4];f=c->s[5];g=c->s[6];h=c->s[7];
 for (int i=0;i<64;i++){t1=h+(R(e,6)^R(e,11)^R(e,25))+((e&f)^(~e&g))+K[i]+w[i];t2=(R(a,2)^R(a,13)^R(a,22))+((a&b)^(a&cc)^(b&cc));h=g;g=f;f=e;e=d+t1;d=cc;cc=b;b=a;a=t1+t2;}
 c->s[0]+=a;c->s[1]+=b;c->s[2]+=cc;c->s[3]+=d;c->s[4]+=e;c->s[5]+=f;c->s[6]+=g;c->s[7]+=h; }
static sha S0;
static int h_sha_new(void) { static const uint32_t iv[8]={0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19}; memcpy(S0.s,iv,32); S0.n=0; S0.bl=0; return 0; }
static void h_sha_update(int h, const void *v, uint32_t n) { const uint8_t *p=v; S0.n+=n; if (S0.bl){ while(n&&S0.bl<64){S0.b[S0.bl++]=*p++;n--;} if(S0.bl==64){blk(&S0,S0.b);S0.bl=0;} } while(n>=64){blk(&S0,p);p+=64;n-=64;} while(n){S0.b[S0.bl++]=*p++;n--;} }
static void h_sha_final(int h, void *out) { uint64_t bits=S0.n*8; uint8_t pad=0x80; h_sha_update(0,&pad,1); uint8_t z=0; while(S0.bl!=56) h_sha_update(0,&z,1); uint8_t L[8]; for(int i=0;i<8;i++)L[i]=bits>>(56-8*i); h_sha_update(0,L,8); uint8_t *o=out; for(int i=0;i<8;i++){o[4*i]=S0.s[i]>>24;o[4*i+1]=S0.s[i]>>16;o[4*i+2]=S0.s[i]>>8;o[4*i+3]=S0.s[i];} }
static int32_t h_deflate(const void *src, uint32_t n, void *dst, uint32_t cap, int level) { uLongf dl = cap; return compress2(dst, &dl, src, n, level) == Z_OK ? (int32_t)dl : -1; }
static int32_t h_inflate(const void *src, uint32_t n, void *dst, uint32_t cap) { uLongf dl = cap; return uncompress(dst, &dl, src, n) == Z_OK ? (int32_t)dl : -1; }
#endif
int main(int argc, char **argv) {
	FILE *f = fopen(argv[1], "rb"); if (!f) { perror(argv[1]); return 1; }
	long mib = atol(argv[2]); int level = argc > 3 ? atoi(argv[3]) : 6;
	size_t C = 1 << 20; uint8_t *b = malloc(C), *z = malloc(C + C / 8 + 1024), *u = malloc(C);
	int h = h_sha_new(); uint64_t zt = 0; double tr = 0, ts = 0, td = 0, ti = 0, t0 = now();
	for (long i = 0; i < mib; i++) {
		double a = now(); size_t k = fread(b, 1, C, f); double a1 = now(); tr += a1 - a; if (!k) break;
		h_sha_update(h, b, k); double a2 = now(); ts += a2 - a1;
		int32_t zl = h_deflate(b, k, z, C + C / 8 + 1024, level); double a3 = now(); td += a3 - a2;
		int32_t ul = h_inflate(z, zl, u, C); double a4 = now(); ti += a4 - a3;
		if (zl < 0 || ul != (int32_t)k || memcmp(u, b, k)) { fprintf(stderr, "roundtrip mismatch at chunk %ld\n", i); return 3; }
		zt += zl;
	}
	uint8_t d[32]; h_sha_final(h, d); char hx[65]; for (int i = 0; i < 32; i++) sprintf(hx + 2 * i, "%02x", d[i]);
	printf("zs sha256 %s deflated %llu ms total %.0f read %.0f sha %.0f deflate %.0f inflate %.0f\n", hx, (unsigned long long)zt, now() - t0, tr, ts, td, ti);
	return 0;
}
