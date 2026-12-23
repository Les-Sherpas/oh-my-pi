#!/usr/bin/env bash
# Resolve a release once, before either platform checks it. `current` rechecks the live tag before publication.
set -euo pipefail

fatal() { echo "FATAL: $*" >&2; exit 1; }
tag_commit() {
  # Prefer the peeled commit of an annotated tag. Do not fetch a mutable ref in later platform jobs.
  local ref="refs/tags/$1" refs
  refs=$(git ls-remote --exit-code origin "$ref" "$ref^{}") || fatal "cannot resolve $ref on origin"
  awk -v ref="$ref" '$2 == ref { tag=$1 } $2 == ref "^{}" { peeled=$1 } END { print (peeled ? peeled : tag) }' <<<"$refs"
}

case "${1:-resolve}" in
  current)
    [[ $(tag_commit "${2:?tag}") = "${3:?source SHA}" ]] || fatal "$2 no longer points at $3"
    exit 0
    ;;
  resolve) ;;
  *) fatal "usage: release-ref.sh [resolve | current TAG SHA]" ;;
esac

commit=${COMMIT:-}
case ${CI_PIPELINE_EVENT:?} in
  tag) tag=${CI_COMMIT_TAG:?}; commit= ;;
  manual)
    tag=${TAG:-}
    if [ -n "$commit" ]; then
      bash scripts/spare/check-release-commit.sh
      tag=v$VERSION
    fi
    ;;
  *) fatal "$CI_PIPELINE_EVENT is no event this builds on" ;;
esac
[[ $tag =~ ^v(([0-9]+\.[0-9]+\.[0-9]+)-spare\.[0-9]+)$ ]] || fatal "'$tag' is not v<upstream>-spare.<n>"
version=${BASH_REMATCH[1]}
upstream=v${BASH_REMATCH[2]}
source=${commit:-$(tag_commit "$tag")}
[[ $source =~ ^[0-9a-f]{40}$ ]] || fatal "cannot resolve $tag to a commit SHA"
if [ "$CI_PIPELINE_EVENT" = tag ]; then
  trigger=$(git rev-parse --verify "${GITHUB_SHA:?tag push SHA}^{commit}")
  [ "$source" = "$trigger" ] || fatal "$tag moved after the push: expected $trigger, got $source"
fi
git fetch --quiet --depth=1 --no-tags origin "$source"
bash scripts/spare/check-tag.sh "$source"
upstream_sha=$(tag_commit "$upstream")
[[ $upstream_sha =~ ^[0-9a-f]{40}$ ]] || fatal "cannot resolve $upstream to a commit SHA"
# Older tagged trees predate the owner-review RPC contract. Test their own full TS gate, not a missing test.
historical=false
if [ "$CI_PIPELINE_EVENT" = manual ] && [ -z "$commit" ] && [[ "$(printf '%s\n' v19.8.11 "$upstream" | sort -V | head -n1)" != v19.8.11 ]]; then
  historical=true
fi
{
  printf 'tag=%s\nversion=%s\nsource=%s\nupstream=%s\nupstream_sha=%s\nhistorical=%s\n' \
    "$tag" "$version" "$source" "$upstream" "$upstream_sha" "$historical"
} | tee -a "${GITHUB_OUTPUT:-/dev/null}"
