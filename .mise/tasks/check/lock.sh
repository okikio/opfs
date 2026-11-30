#!/usr/bin/env bash
#MISE description="Check that mise.lock covers every pinned tool on every locked platform"
#MISE depends=[]
# `mise lock --check` reads only the lockfile and runs offline. It fails when a locked install would refuse a tool:
# a version in mise.toml that the lock does not hold, or a platform entry without its URL or checksum.
set -euo pipefail
exec mise lock --check
