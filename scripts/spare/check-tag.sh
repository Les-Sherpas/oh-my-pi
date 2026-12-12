#!/usr/bin/env bash
# Fails unless the commit being released is on the les-sherpas branch: a release tag pushed on any other commit
# must never publish. Usage: bash scripts/spare/check-tag.sh <commit-sha> [remote, default origin]
set -euo pipefail
sha="${1:?usage: check-tag.sh <commit-sha> [remote]}"
remote="${2:-origin}"
refuse() {
  echo "FATAL: $sha is not on $remote/les-sherpas: refusing to release it" >&2
  exit 1
}
git fetch --quiet --no-tags "$remote" "+refs/heads/les-sherpas:refs/remotes/$remote/les-sherpas"
# A shallow clone (Woodpecker's on Linux agents) cuts les-sherpas' history above older tagged commits, so the ancestry
# check cannot reach them: deepen the branch, doubling, until the commit is reachable; refuse once a deepen adds nothing
# (the branch's history is complete). --deepen never shortens the history a deeper clone already has.
deepen=64
while ! git merge-base --is-ancestor "$sha" "refs/remotes/$remote/les-sherpas" 2>/dev/null; do
  [ "$(git rev-parse --is-shallow-repository)" = true ] || refuse
  before="$(git rev-list --count "refs/remotes/$remote/les-sherpas")"
  git fetch --quiet --no-tags --deepen="$deepen" "$remote" "+refs/heads/les-sherpas:refs/remotes/$remote/les-sherpas"
  [ "$(git rev-list --count "refs/remotes/$remote/les-sherpas")" -gt "$before" ] || refuse
  deepen=$((deepen * 2))
done
