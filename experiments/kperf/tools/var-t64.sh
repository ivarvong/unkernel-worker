# variant: 64K-entry block table (2 x 32768 sets), arena 448K - 130K slots (the same KW_CPU_SIZE)
sed -i 's/^const nsets = 16384;/const nsets = 32768;/; s/^const nops = 448 \* 1024;/const nops = 318 * 1024;/' src/emu/kwemu.zig
grep -n '^const nsets\|^const nops' src/emu/kwemu.zig
