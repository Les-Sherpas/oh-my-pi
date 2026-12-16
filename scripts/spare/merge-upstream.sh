#!/usr/bin/env bash
# Merges upstream into the fork: bash scripts/spare/merge-upstream.sh [<upstream ref>, default upstream/main]
# Remotes: origin = Les-Sherpas/oh-my-pi, upstream = can1357/oh-my-pi. les-sherpas' history is never rewritten: the sync
# is one merge commit on a `spare-sync/<sha>` branch off origin/les-sherpas, landed through a pull request. Stops on a
# conflict like any merge: resolve, `git commit`, then follow the printed steps. FORK.md has the whole routine.
set -euo pipefail
ref="${1:-upstream/main}"

git fetch upstream main --tags
git fetch origin les-sherpas
# build-release.ts reads the upstream release tag the version names (v19.7.0 for 19.7.0-spare.1) from origin.
release="v$(git show "$ref:packages/natives/package.json" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).version)')"
git rev-parse -q --verify "refs/tags/$release" >/dev/null || { echo "FATAL: $ref carries version ${release#v}, but upstream has no tag $release" >&2; exit 2; }
git push origin "refs/tags/$release:refs/tags/$release"
branch="spare-sync/$(git rev-parse --short "$ref")"
git switch -c "$branch" origin/les-sherpas
git merge --no-ff -m "Merge upstream $(git describe --tags "$ref") into les-sherpas" "$ref"

cat <<EOF
Merged on $branch. Next:
  bun install --frozen-lockfile
  bash scripts/spare/gate.sh
  git push -u origin $branch   # then a pull request into les-sherpas
  bash scripts/spare/disable-upstream-workflows.sh   # once merged, if upstream added a workflow
  ${release}-spare.1 is the next release tag (FORK.md, "Release")
EOF
