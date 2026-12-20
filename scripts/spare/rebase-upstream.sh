#!/usr/bin/env bash
# Rebases the fork's own commits onto upstream `main`: bash scripts/spare/rebase-upstream.sh [YYYY-MM-DD, default today]
# Remotes: origin = Les-Sherpas/oh-my-pi, upstream = can1357/oh-my-pi. FORK.md, "Syncing with upstream", has the routine.
#
# The fork's commits are the last landing's rebased stack plus every commit merged into les-sherpas after it. A landing
# is the commit "Rebase fork onto upstream <sha>" whose parents are the old les-sherpas tip and the rebased tip
# (spare-rebase/<date>); before the first landing, they are `git log --no-merges upstream/main..origin/les-sherpas`.
# Each is cherry-picked (-x) onto upstream/main on spare-rebase/<date>; one upstream already carries becomes empty and is
# dropped (--empty=drop). Stops on a conflict like any cherry-pick: resolve, `git cherry-pick --continue`.
set -euo pipefail
date="${1:-$(date +%F)}"
[[ "$date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "FATAL: $date is not YYYY-MM-DD" >&2; exit 2; }

git fetch upstream main --tags
git fetch origin les-sherpas
land="$(git log --format=%H -1 -E --grep='^Rebase fork onto upstream [0-9a-f]{7,40}$' origin/les-sherpas)"
if [ -n "$land" ]; then
  base="$(git log -1 --format=%s "$land" | sed -E 's/^Rebase fork onto upstream //')"
  picks="$(git rev-list --reverse --no-merges "$base..$land^2"; git rev-list --reverse --no-merges "$land..origin/les-sherpas")"
else
  base="$(git merge-base origin/les-sherpas upstream/main)"
  picks="$(git rev-list --reverse --no-merges upstream/main..origin/les-sherpas)"
fi
if [ "$(git rev-parse "$base^{commit}")" = "$(git rev-parse upstream/main)" ]; then
  echo "upstream/main is still $base, the base of the last rebase: nothing to do"
  exit 0
fi
echo "rebasing $(echo "$picks" | wc -l | tr -d ' ') fork commits from $(git rev-parse --short=10 "$base") onto upstream/main $(git rev-parse --short=10 upstream/main)"
echo "already upstream by patch id (dropped as empty):"
for c in $picks; do
  [ -z "$(git cherry upstream/main "$c" "$c^" | grep '^+' || true)" ] && git log -1 --format='  %h %s' "$c"
done

git switch -c "spare-rebase/$date" upstream/main
git branch --unset-upstream 2>/dev/null || true
# shellcheck disable=SC2086 # one argument per commit
git cherry-pick -x --empty=drop $picks

cat <<EOF
Rebased on spare-rebase/$date. Next (FORK.md, "Syncing with upstream"):
  bun install --frozen-lockfile && bun run gen:rpc   # regenerate the wire if the rebase touched it
  bash scripts/spare/gate.sh
  git push -u origin spare-rebase/$date              # pull request into les-sherpas, for review and CI only
  git branch spare-land/$date "\$(git commit-tree "spare-rebase/$date^{tree}" -p origin/les-sherpas -p spare-rebase/$date \\
    -m "Rebase fork onto upstream $(git rev-parse upstream/main)")"
  git push -u origin spare-land/$date                # the pull request that lands, with a merge commit
EOF
