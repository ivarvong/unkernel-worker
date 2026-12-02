// posix_spawnp with file actions and a pipe, the errno of a missing program, popen, system, and fork (ENOSYS).
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/wait.h>
#include <errno.h>
extern char **environ;
int main(void) {
	int p[2]; pipe(p);
	posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
	posix_spawn_file_actions_adddup2(&fa, p[1], 1); posix_spawn_file_actions_addclose(&fa, p[0]); posix_spawn_file_actions_addclose(&fa, p[1]);
	pid_t pid; char *av[] = { "uname", "-m", 0 };
	int r = posix_spawnp(&pid, "uname", &fa, 0, av, environ);
	close(p[1]); char buf[64] = { 0 }; int n = read(p[0], buf, 63), st;
	waitpid(pid, &st, 0);
	printf("spawnp r=%d pid>0=%d out=%.*s status=%d\n", r, pid > 0, n > 0 ? n - 1 : 0, buf, WEXITSTATUS(st));
	char *bad[] = { "nope", 0 };
	r = posix_spawn(&pid, "/no/such/program", 0, 0, bad, environ); printf("missing: %d (%s)\n", r, strerror(r));
	FILE *f = popen("echo popen-$((6*7)); exit 5", "r"); fgets(buf, sizeof buf, f); printf("popen: %s status=%d\n", strtok(buf, "\n"), WEXITSTATUS(pclose(f)));
	printf("system: %d\n", WEXITSTATUS(system("test -d /data && exit 3")));
	printf("fork: %d %s\n", (int)fork(), strerror(errno));
	return 0;
}
