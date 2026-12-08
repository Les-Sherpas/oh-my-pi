#!/usr/bin/env bash
# Fails unless the commit being released is on the spare-cycles branch: a release tag pushed on any other commit
# must never publish. Usage: bash scripts/spare/check-tag.sh <commit-sha> [remote, default origin]
set -euo pipefail
sha="${1:?usage: check-tag.sh <commit-sha> [remote]}"
remote="${2:-origin}"
git fetch --quiet --no-tags "$remote" "+refs/heads/spare-cycles:refs/remotes/$remote/spare-cycles"
if ! git merge-base --is-ancestor "$sha" "refs/remotes/$remote/spare-cycles"; then
  echo "FATAL: $sha is not on $remote/spare-cycles: refusing to release it" >&2
  exit 1
fi
