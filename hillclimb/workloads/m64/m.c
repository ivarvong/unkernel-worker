// freestanding micro: the same C for wasm32 and wasm64 (memory64), to price 64-bit pointers and bounds checks in V8
typedef unsigned long long u64; typedef unsigned int u32; typedef unsigned char u8;
#define N (1u << 22)
static u32 a[N]; static u8 buf[1 << 22], dst[1 << 22];
struct node { struct node *next; long v; }; static struct node nodes[1 << 20];
__attribute__((export_name("run"))) u64 run(int k, int n) {
	u64 s = 0;
	if (k == 0) { u32 x = 1; for (int i = 0; i < n; i++) { x = x * 1664525u + 1013904223u; s += x ^ (x >> 7); } }            // int
	else if (k == 1) { for (int r = 0; r < n; r++) for (u32 i = 0; i < N; i++) { a[i] = a[i] * 31 + i; s += a[i]; } }            // array walk
	else if (k == 2) { u32 m = (1 << 20) - 1, j = 0; for (u32 i = 0; i <= m; i++) { u32 t = (i * 7919u + 13) & m; nodes[i].next = &nodes[t]; nodes[i].v = i; }
		struct node *p = nodes; for (int i = 0; i < n; i++) { s += p->v; p = p->next; } }                                          // pointer chase
	else if (k == 3) { for (int r = 0; r < n; r++) { for (u32 i = 0; i < sizeof buf; i++) dst[i] = buf[i] + (u8)r; s += dst[r & 4095]; } } // byte copy loop
	else if (k == 4) { u32 h = 2166136261u; for (int r = 0; r < n; r++) for (u32 i = 0; i < sizeof buf; i++) { h = (h ^ buf[i]) * 16777619u; } s = h; } // hash bytes
	return s;
}
