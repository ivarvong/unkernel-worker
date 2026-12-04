#ifdef KW_POSIX_SPAWN
{
	/* kwlibc (wasm64): no fork. The same child setup as the fork path, as posix_spawn file actions. */
	int null_fd = -1, r = 0;
	pid_t pid = -1;
	char **childenv;
	struct strvec argv = STRVEC_INIT;
	posix_spawn_file_actions_t fa;

	if (prepare_cmd(&argv, cmd) < 0) {
		failed_errno = errno;
		cmd->pid = -1;
		if (!cmd->silent_exec_failure)
			error_errno("cannot run %s", cmd->args.v[0]);
		goto end_of_spawn;
	}
	trace_argv_printf(&argv.v[1], "trace: start_command:");
	if (cmd->no_stdin || cmd->no_stdout || cmd->no_stderr)
		null_fd = xopen("/dev/null", O_RDWR | O_CLOEXEC);
	childenv = prep_childenv(cmd->env.v);
	posix_spawn_file_actions_init(&fa);
#define KWDUP(f, t) do { if ((f) != (t)) posix_spawn_file_actions_adddup2(&fa, (f), (t)); } while (0)
#define KWCLOSE(f, t) do { if ((f) != (t)) posix_spawn_file_actions_addclose(&fa, (f)); } while (0)
	if (cmd->no_stdin)
		KWDUP(null_fd, 0);
	else if (need_in) {
		KWDUP(fdin[0], 0); KWCLOSE(fdin[0], 0); KWCLOSE(fdin[1], 0);
	} else if (cmd->in) {
		KWDUP(cmd->in, 0); KWCLOSE(cmd->in, 0);
	}
	if (cmd->no_stderr)
		KWDUP(null_fd, 2);
	else if (need_err) {
		KWDUP(fderr[1], 2); KWCLOSE(fderr[0], 2); KWCLOSE(fderr[1], 2);
	} else if (cmd->err > 1) {
		KWDUP(cmd->err, 2); KWCLOSE(cmd->err, 2);
	}
	if (cmd->no_stdout)
		KWDUP(null_fd, 1);
	else if (cmd->stdout_to_stderr)
		posix_spawn_file_actions_adddup2(&fa, 2, 1);
	else if (need_out) {
		KWDUP(fdout[1], 1); KWCLOSE(fdout[0], 1); KWCLOSE(fdout[1], 1);
	} else if (cmd->out > 1) {
		KWDUP(cmd->out, 1); KWCLOSE(cmd->out, 1);
	}
#undef KWDUP
#undef KWCLOSE
	if (cmd->dir)
		posix_spawn_file_actions_addchdir_np(&fa, cmd->dir);
	r = posix_spawn(&pid, argv.v[1], &fa, NULL, (char *const *) argv.v + 1, (char *const *) childenv);
	if (r == ENOEXEC)
		r = posix_spawn(&pid, argv.v[0], &fa, NULL, (char *const *) argv.v, (char *const *) childenv);
	posix_spawn_file_actions_destroy(&fa);
	if (r) {
		failed_errno = errno = r;
		cmd->pid = -1;
		if (!(cmd->silent_exec_failure && r == ENOENT))
			error_errno("cannot spawn %s", cmd->args.v[0]);
	} else {
		cmd->pid = pid;
		if (cmd->clean_on_exit)
			mark_child_for_cleanup(cmd->pid, cmd);
	}
	if (null_fd >= 0)
		close(null_fd);
	strvec_clear(&argv);
	free(childenv);
}
end_of_spawn:
#elif !defined(GIT_WINDOWS_NATIVE)
