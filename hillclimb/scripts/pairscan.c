/* Count A64 adjacent flag-setting ALU + B.cond pairs in an ELF/raw image. */
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>

static int is_flag_alu(uint32_t w) {
	unsigned op0 = (w >> 25) & 0x16; /* rough */
	/* Data-processing immediate: op0=100x, add/sub imm S=1: bits 28-24 = 10001, bit 29=1 */
	if (((w >> 24) & 0x1f) == 0x11 && (w & (1u << 29))) return 1; /* ADDS/SUBS imm */
	/* Logical imm S=1 (ANDS): bits 28-23 = 111001?  sf 111001 n ... ANDS imm: bits 28-23=111001 */
	if (((w >> 23) & 0x3f) == 0x39) return 1; /* ANDS imm (sf 111001) */
	/* DP register add/sub shifted/extended S=1: bits 28-24 = 01011, bit 29=1 -> 0x2b / 0x6b / 0xab / 0xeb */
	if (((w >> 24) & 0x1f) == 0x0b && (w & (1u << 29))) return 1;
	/* Logical shifted reg ANDS: bits 28-24=01010, opc=11 (bits 30-29=11) -> 0x6a / 0xea */
	if (((w >> 24) & 0x1f) == 0x0a && ((w >> 29) & 3) == 3) return 1;
	/* ADC/SBC S=1: bits 28-21 = 11010000, bit 29=1 */
	if (((w >> 21) & 0xff) == 0xd0 && (w & (1u << 29))) return 1;
	/* CCMP/CCMN register or imm */
	if (((w >> 21) & 0x7f9) == 0x3d2 || ((w >> 21) & 0x7f9) == 0x3d0) {
		/* more precise: 0x3A4xxxxx etc. */
	}
	/* CCMN/CCMP: sf 0111010 ... */
	if (((w >> 21) & 0x7fd) == 0x3d2) return 1;
	if (((w >> 21) & 0x7fd) == 0x3d0) return 1;
	return 0;
}
static int is_bcond(uint32_t w) {
	/* B.cond: 01010100 imm19 0 cond */
	return (w & 0xff000010u) == 0x54000000u;
}

int main(int argc, char **argv) {
	if (argc < 2) { fprintf(stderr, "usage: pairscan FILE...\n"); return 2; }
	for (int a = 1; a < argc; a++) {
		int fd = open(argv[a], O_RDONLY);
		if (fd < 0) { perror(argv[a]); continue; }
		struct stat st; if (fstat(fd, &st)) { perror("fstat"); close(fd); continue; }
		size_t n = (size_t)st.st_size;
		void *p = mmap(NULL, n, PROT_READ, MAP_PRIVATE, fd, 0);
		close(fd);
		if (p == MAP_FAILED) { perror("mmap"); continue; }
		const unsigned char *b = p;
		/* If ELF, scan PT_LOAD executable segments; else whole file 4-aligned. */
		uint64_t words = 0, flag = 0, adj = 0, bconds = 0;
		int elf = n >= 64 && b[0]==0x7f && b[1]=='E' && b[2]=='L' && b[3]=='F';
		if (elf && b[4]==2 && b[5]==1) { /* ELF64 LE */
			uint64_t phoff; uint16_t phentsize, phnum;
			memcpy(&phoff, b+32, 8);
			memcpy(&phentsize, b+54, 2);
			memcpy(&phnum, b+56, 2);
			for (int i = 0; i < phnum; i++) {
				const unsigned char *ph = b + phoff + (uint64_t)i * phentsize;
				uint32_t type, flags; uint64_t off, filesz;
				memcpy(&type, ph, 4);
				memcpy(&flags, ph+4, 4);
				memcpy(&off, ph+8, 8);
				memcpy(&filesz, ph+32, 8);
				if (type != 1 || !(flags & 1)) continue; /* PT_LOAD + PF_X */
				if (off + filesz > n) continue;
				const uint32_t *w = (const uint32_t *)(b + off);
				size_t nw = filesz / 4;
				for (size_t k = 0; k < nw; k++) {
					uint32_t x = w[k];
					words++;
					if (is_bcond(x)) bconds++;
					if (is_flag_alu(x)) {
						flag++;
						if (k + 1 < nw && is_bcond(w[k+1])) adj++;
					}
				}
			}
		} else {
			const uint32_t *w = (const uint32_t *)b;
			size_t nw = n / 4;
			for (size_t k = 0; k < nw; k++) {
				uint32_t x = w[k];
				words++;
				if (is_bcond(x)) bconds++;
				if (is_flag_alu(x)) {
					flag++;
					if (k + 1 < nw && is_bcond(w[k+1])) adj++;
				}
			}
		}
		munmap(p, n);
		printf("%s words=%llu flag_alu=%llu (%.2f%%) bcond=%llu (%.2f%%) adjacent_flag_bcond=%llu (%.2f%% of words, %.2f%% of flag_alu)\n",
			argv[a],
			(unsigned long long)words,
			(unsigned long long)flag, words ? 100.0*flag/words : 0,
			(unsigned long long)bconds, words ? 100.0*bconds/words : 0,
			(unsigned long long)adj, words ? 100.0*adj/words : 0,
			flag ? 100.0*adj/flag : 0);
	}
	return 0;
}
