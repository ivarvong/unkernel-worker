// A kwlibc smoke test: argv, environ, stat with the guest's mode and owner, malloc (brk and mmap), setjmp, long double
// printf, a file written, chmod, read back, errno. Exit code 42. Expected output: hillclimb/scripts/verify-native.mjs.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <setjmp.h>
#include <sys/stat.h>
#include <unistd.h>
#include <errno.h>
static jmp_buf jb;
int main(int argc, char **argv) {
	printf("hello from %s, argc=%d, pid=%d, uid=%d, PWD=%s\n", argv[0], argc, getpid(), getuid(), getenv("PWD"));
	for (int i = 1; i < argc; i++) printf(" arg %d: %s\n", i, argv[i]);
	struct stat s; if (stat("/etc/passwd", &s) == 0) printf("/etc/passwd: mode %o uid %d size %ld\n", s.st_mode, s.st_uid, (long)s.st_size);
	char *big = malloc(3 << 20); memset(big, 7, 3 << 20); char *b2 = malloc(100000); printf("malloc %p %p %d\n", big, b2, big[12345]); free(big);
	if (!setjmp(jb)) longjmp(jb, 5); else puts("longjmp ok");
	FILE *f = fopen("/tmp/kwlibc-test.txt", "w"); fprintf(f, "%.3Lf %g\n", 3.14159L, 2.5); fclose(f); chmod("/tmp/kwlibc-test.txt", 0640);
	char line[64]; f = fopen("/tmp/kwlibc-test.txt", "r"); fgets(line, sizeof line, f); fclose(f); printf("read back: %s", line);
	printf("nonexistent: %d %s\n", access("/nonexistent", F_OK), strerror(errno));
	return 42;
}
