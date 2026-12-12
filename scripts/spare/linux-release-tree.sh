#!/usr/bin/env bash
# Checks out the tree of the fork release linux-deb.yaml builds into ./release-tree (a git worktree), next to this
# pipeline's own checkout, which keeps the packaging scripts. Writes ./release.env (TAG, VERSION) for the later steps.
#   tag event  the pushed v<upstream>-spare.<n> tag.
#   manual     the TAG variable; without it there is nothing to do: release.env gets an empty TAG and the run succeeds.
# Refuses a tag off les-sherpas (check-tag.sh). SOURCE_TOKEN (secret source_token: Contents read on
# Les-Sherpas/oh-my-pi) authenticates the fetches through a header in this script's environment alone: the repository is
# private and the clone step's credentials do not reach later steps. The trees build-release.ts diffs are fetched here,
# so the build step needs no network for git.
set -euo pipefail

case ${CI_PIPELINE_EVENT:?} in
  tag) tag=${CI_COMMIT_TAG:?} ;;
  manual) tag=${TAG:-} ;;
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

: "${SOURCE_TOKEN:?the source_token secret is empty: a PAT with Contents read on Les-Sherpas/oh-my-pi}"
auth="$(printf 'x-access-token:%s' "$SOURCE_TOKEN" | base64 | tr -d '\n')"
# git reads the header from its environment: an argument would show the token to every process list on the host.
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"
export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth"

git fetch --no-tags origin "+refs/tags/$tag:refs/tags/$tag" "+refs/tags/$upstream_tag:refs/tags/$upstream_tag"
commit="$(git rev-parse "refs/tags/$tag^{commit}")"
bash scripts/spare/check-tag.sh "$commit"
rm -rf release-tree
git worktree prune
git worktree add --detach release-tree "$commit"
git -C release-tree log -1 --format='%H %s'
git -C release-tree diff --name-only "$upstream_tag" HEAD -- crates Cargo.toml Cargo.lock >/dev/null
printf 'TAG=%s\nVERSION=%s\n' "$tag" "$version" >release.env
cat release.env
