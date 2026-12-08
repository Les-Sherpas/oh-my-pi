#!/usr/bin/env bash
# Moves the fork's patch stack onto a new upstream release: bash scripts/spare/rebase-onto.sh v19.4.10
# Remotes: origin = spare-cycles/oh-my-pi, upstream = can1357/oh-my-pi. Stops on a conflict like any rebase: resolve,
# `git rebase --continue`, then follow the printed steps. FORK.md has the whole routine.
set -euo pipefail
new="${1:?usage: rebase-onto.sh <upstream release tag, e.g. v19.4.10>}"
[[ "$new" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "FATAL: $new is not a vX.Y.Z upstream release tag" >&2; exit 2; }

git fetch upstream main --tags
git fetch origin spare-cycles
old="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-spare*' origin/spare-cycles)"
echo "moving origin/spare-cycles from $old onto $new"

git push origin "refs/tags/$new:refs/tags/$new" "refs/remotes/upstream/main:refs/heads/upstream"
git switch -C "spare-rebase/$new" origin/spare-cycles
git rebase --onto "$new" "$old"

cat <<EOF
Rebased. Next:
  bash scripts/spare/gate.sh
  git push origin origin/spare-cycles:refs/tags/spare-archive/$old
  git push --force-with-lease=spare-cycles:$(git rev-parse origin/spare-cycles) origin HEAD:spare-cycles
  git tag ${new}-spare.1 && git push origin ${new}-spare.1   # Woodpecker builds and publishes it
EOF
