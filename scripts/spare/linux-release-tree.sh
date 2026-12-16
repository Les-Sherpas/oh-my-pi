#!/usr/bin/env bash
# Checks out the tree of the fork release fork-release.yml's linux job builds into ./release-tree (a git worktree), next
# to the run's own checkout, which keeps the packaging scripts. Writes ./release.env (TAG, VERSION) for the later steps.
#   tag event  the pushed v<upstream>-spare.<n> tag.
#   manual     the TAG variable; without it there is nothing to do: release.env gets an empty TAG and the run succeeds.
#              COMMIT=<sha> with VERSION=<upstream>-spare.<n> instead checks that commit out as the unreleased release
#              v$VERSION, a dry run only (check-release-commit.sh); release.env then names TAG=v$VERSION.
# Refuses a commit off les-sherpas (check-tag.sh). The repository is public, so the fetches need no credentials. The trees
# build-release.ts diffs are fetched here, so the build step needs no network for git.
set -euo pipefail

commit=
case ${CI_PIPELINE_EVENT:?} in
  tag) tag=${CI_COMMIT_TAG:?} ;;
  manual)
    tag=${TAG:-}
    if [ -n "${COMMIT:-}" ]; then
      bash scripts/spare/check-release-commit.sh
      tag=v$VERSION
      commit=$COMMIT
    fi
    ;;
  *) echo "FATAL: $CI_PIPELINE_EVENT is no event this ships on" >&2; exit 1 ;;
esac
if [ -z "$tag" ]; then
  printf 'TAG=\nVERSION=\n' >release.env
  echo "no TAG: nothing to do (a manual run builds the release named by TAG=v<upstream>-spare.<n>)"
  exit 0
fi
[[ $tag =~ ^v(([0-9]+\.[0-9]+\.[0-9]+)-spare\.[0-9]+)$ ]] || { echo "FATAL: $tag is not a v<upstream>-spare.<n> tag" >&2; exit 1; }
version=${BASH_REMATCH[1]}
upstream_tag=v${BASH_REMATCH[2]}

if [ -n "$commit" ]; then
  git fetch --no-tags origin "$commit" "+refs/tags/$upstream_tag:refs/tags/$upstream_tag"
else
  git fetch --no-tags origin "+refs/tags/$tag:refs/tags/$tag" "+refs/tags/$upstream_tag:refs/tags/$upstream_tag"
  commit="$(git rev-parse "refs/tags/$tag^{commit}")"
fi
bash scripts/spare/check-tag.sh "$commit"
rm -rf release-tree
git worktree prune
git worktree add --detach release-tree "$commit"
git -C release-tree log -1 --format='%H %s'
git -C release-tree diff --name-only "$upstream_tag" HEAD -- crates Cargo.toml Cargo.lock >/dev/null
printf 'TAG=%s\nVERSION=%s\n' "$tag" "$version" >release.env
cat release.env
