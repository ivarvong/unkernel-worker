// SPDX-License-Identifier: MIT
// kwstat: stat, lstat, fstat and fstatat with the guest's permission bits and owner (the link wraps wasi-libc's: see kwcompat.h). src/wasmexec.ts puts mode (12 bits) | uid (22) | gid (22) in the 7 padding bytes after the filetype of
// a WASI filestat; wasi-libc drops them.
//   clang --target=wasm32-wasip1 -O2 -c kwstat.c -o kwstat.o     (into libkwcompat.a)
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <wasi/api.h>
#include <wasi/libc.h>
#include <wasi/libc-find-relpath.h>

static void fill(struct stat *s, const __wasi_filestat_t *f) {
	uint64_t w; memcpy(&w, (const char *)f + 16, 8);
	uint64_t ext = w >> 8;
	mode_t type;
	switch (f->filetype) {
	case __WASI_FILETYPE_BLOCK_DEVICE: type = S_IFBLK; break;
	case __WASI_FILETYPE_CHARACTER_DEVICE: type = S_IFCHR; break;
	case __WASI_FILETYPE_DIRECTORY: type = S_IFDIR; break;
	case __WASI_FILETYPE_REGULAR_FILE: type = S_IFREG; break;
	case __WASI_FILETYPE_SOCKET_DGRAM: case __WASI_FILETYPE_SOCKET_STREAM: type = S_IFSOCK; break;
	case __WASI_FILETYPE_SYMBOLIC_LINK: type = S_IFLNK; break;
	default: type = 0;
	}
	memset(s, 0, sizeof *s);
	s->st_dev = f->dev; s->st_ino = f->ino; s->st_nlink = f->nlink; s->st_size = f->size;
	s->st_mode = type | (ext & 07777); s->st_uid = (ext >> 12) & 0x3fffff; s->st_gid = (ext >> 34) & 0x3fffff;
	s->st_atim.tv_sec = f->atim / 1000000000u; s->st_atim.tv_nsec = f->atim % 1000000000u;
	s->st_mtim.tv_sec = f->mtim / 1000000000u; s->st_mtim.tv_nsec = f->mtim % 1000000000u;
	s->st_ctim.tv_sec = f->ctim / 1000000000u; s->st_ctim.tv_nsec = f->ctim % 1000000000u;
	s->st_blksize = 4096; s->st_blocks = (f->size + 511) / 512;
}
static int at(int dirfd, const char *path, struct stat *s, int follow) {
	__wasi_filestat_t f;
	__wasi_errno_t e = __wasi_path_filestat_get(dirfd, follow ? __WASI_LOOKUPFLAGS_SYMLINK_FOLLOW : 0, path, &f);
	if (e) { errno = e; return -1; }
	fill(s, &f); return 0;
}
static int rel(const char *path, struct stat *s, int follow) {
	const char *abs; char *buf = 0; size_t len = 0;
	int dirfd = __wasilibc_find_relpath_alloc(path, &abs, &buf, &len, 1); // kwcompat.c calls chdir, so this exists
	if (dirfd < 0) return -1;
	int ret = at(dirfd, buf, s, follow);
	free(buf); return ret;
}
int __wrap_fstat(int fd, struct stat *s) {
	__wasi_filestat_t f;
	__wasi_errno_t e = __wasi_fd_filestat_get(fd, &f);
	if (e) { errno = e; return -1; }
	fill(s, &f); return 0;
}
int __wrap_stat(const char *path, struct stat *s) { return rel(path, s, 1); }
int __wrap_lstat(const char *path, struct stat *s) { return rel(path, s, 0); }
int __wrap_fstatat(int dirfd, const char *path, struct stat *s, int flags) {
	if (dirfd == AT_FDCWD || path[0] == '/') return rel(path, s, !(flags & AT_SYMLINK_NOFOLLOW));
	return at(dirfd, path, s, !(flags & AT_SYMLINK_NOFOLLOW));
}
