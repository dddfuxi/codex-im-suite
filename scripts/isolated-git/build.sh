#!/usr/bin/env bash
set -eu
export PATH=/ucrt64/bin:/usr/bin
export LC_ALL=C
cd "$(cygpath -u "$CTI_GIT_SOURCE")"
exec make -j "$CTI_GIT_JOBS" NO_RUST=YesPlease 'version_gen=$(SHELL_PATH) ./GIT-VERSION-GEN . "$(2)" "$(3)"' git.exe
