/* Static linking only. */
#define LDSO_ARCH "wasm64"
#define NO_LEGACY_INITFINI
#define REL_SYMBOLIC    0x7fffff00
#define REL_GOT         0x7fffff01
#define REL_PLT         0x7fffff02
#define REL_RELATIVE    0x7fffff03
#define REL_COPY        0x7fffff04
#define REL_DTPMOD      0x7fffff05
#define REL_DTPOFF      0x7fffff06
#define REL_TPOFF       0x7fffff07
#define CRTJMP(pc,sp) __builtin_trap()
