#!/usr/bin/env bash
# Moves the fork's patch stack onto a new upstream release: bash scripts/spare/rebase-onto.sh v19.4.10
# Remotes: origin = Les-Sherpas/oh-my-pi, upstream = can1357/oh-my-pi. origin's `main` mirrors upstream's `main`: this
# script fast-forwards it (never forces), so it is the branch GitHub's fork sync and upstream pull requests use. Stops on a
# conflict like any rebase: resolve, `git rebase --continue`, then follow the printed steps. FORK.md has the whole routine.
set -euo pipefail
new="${1:?usage: rebase-onto.sh <upstream release tag, e.g. v19.4.10>}"
[[ "$new" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "FATAL: $new is not a vX.Y.Z upstream release tag" >&2; exit 2; }

git fetch upstream main --tags
git fetch origin les-sherpas
old="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-spare*' origin/les-sherpas)"
echo "moving origin/les-sherpas from $old onto $new"

git push origin "refs/tags/$new:refs/tags/$new" "refs/remotes/upstream/main:refs/heads/main"
# main now holds upstream's workflows: a workflow upstream added since the last run must not run on the fork.
bash scripts/spare/disable-upstream-workflows.sh
git switch -C "spare-rebase/$new" origin/les-sherpas
git rebase --onto "$new" "$old"

cat <<EOF
Rebased. Next:
  bash scripts/spare/gate.sh
  git push origin origin/les-sherpas:refs/tags/spare-archive/$old
  git push --force-with-lease=les-sherpas:$(git rev-parse origin/les-sherpas) origin HEAD:les-sherpas
  bash scripts/spare/disable-upstream-workflows.sh   # GitHub lists a new upstream workflow once it is on les-sherpas
  git tag ${new}-spare.1 && git push origin ${new}-spare.1   # .github/workflows/fork-release.yml builds and publishes it
EOF
