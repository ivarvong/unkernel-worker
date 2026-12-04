import sys
p=sys.argv[1]; s=open(p).read()
anchor="#ifndef GIT_WINDOWS_NATIVE\n{\n\tint notify_pipe[2];"
assert s.count(anchor)==1
s=s.replace(anchor, open(sys.argv[2]).read()+"{\n\tint notify_pipe[2];")
s=s.replace('#include "compat/nonblock.h"\n','#include "compat/nonblock.h"\n#ifdef KW_POSIX_SPAWN\n#include <spawn.h>\n#endif\n',1)
open(p,'w').write(s)
