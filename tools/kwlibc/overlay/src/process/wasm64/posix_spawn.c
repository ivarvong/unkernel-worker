#include <spawn.h>
#include <stdlib.h>
#include <unistd.h>
#include "syscall.h"
#include "../fdop.h"

/*
 * posix_spawn is the host's: a wasm module cannot fork (its stack cannot be
 * copied) and cannot share its memory with a vfork child. The host reads
 * this request and the file actions (struct fdop, fdop.h) from the module's
 * memory, forks the kernel task, and in the child applies the attributes
 * and actions and execs, with no wasm instance of this program there
 * (unkernel-worker src/native-wasi.ts). The result is posix_spawn's: 0 and
 * the pid, or the errno of whatever failed in the child (through a
 * close-on-exec pipe, as musl's own posix_spawn reports it).
 */
#define KW_SYS_SPAWN 0x6b7700

struct kw_spawn {
	pid_t *res;
	const char *path;
	const struct fdop *actions;
	const posix_spawnattr_t *attr;
	char *const *argv, *const *envp;
	const char *search;	/* posix_spawnp: the PATH to look path up in */
	int pipe[2], err;	/* the host's scratch */
};

extern char **__environ;

int posix_spawn(pid_t *restrict res, const char *restrict path,
	const posix_spawn_file_actions_t *fa,
	const posix_spawnattr_t *restrict attr,
	char *const argv[restrict], char *const envp[restrict])
{
	const char *search = 0;
	if (attr && attr->__fn) { /* posix_spawnp set it (to __execvpe) */
		search = getenv("PATH");
		if (!search) search = "/usr/local/bin:/bin:/usr/bin";
	}
	struct kw_spawn s = { res, path, fa ? fa->__actions : 0, attr, argv, envp ? envp : __environ, search };
	long r = __syscall(KW_SYS_SPAWN, &s);
	return r < 0 ? -r : 0;
}
