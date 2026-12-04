# sourced: C_<name> = the exact command (run in repo dir), same in prod guest and Linux container
CF="-c core.deltaBaseCacheLimit=8m -c core.packedGitLimit=32m -c core.packedGitWindowSize=4m -c pack.windowMemory=8m -c pack.deltaCacheSize=4m -c pack.threads=1 -c gc.auto=0"
C_status="git $CF status --porcelain=v2 --branch | sha256sum | cut -c1-16"
C_log="git $CF log -n 50 --format='%H %an %s' | sha256sum | cut -c1-16"
C_diff="git $CF diff HEAD~50 | sha256sum | cut -c1-16"
C_fsck="git $CF fsck --full 2>&1 | sha256sum | cut -c1-16"
C_repack="git $CF repack -a -d -f -q && git count-objects -v | grep in-pack"
