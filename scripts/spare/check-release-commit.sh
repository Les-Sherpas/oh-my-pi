#!/usr/bin/env bash
# Refuses a fork-release.yml COMMIT build that is not a dry run of an unreleased version. A COMMIT build (manual run,
# COMMIT=<sha> VERSION=<upstream>-spare.<n>) builds, packages, signs and notarizes that commit as release v$VERSION
# would, and publishes nothing, so it must never stand in for a release: no TAG beside it, DRY_RUN on, a full sha, and
# no v$VERSION tag on the remote (a released version is dry-run by its tag, TAG=v$VERSION). Whether the commit is on
# les-sherpas is check-tag.sh's, once it is fetched.
# Usage: COMMIT=… VERSION=… [TAG=…] DRY_RUN=… bash scripts/spare/check-release-commit.sh [remote, default origin]
set -euo pipefail
remote="${1:-origin}"
fatal() {
  echo "FATAL: $*" >&2
  exit 1
}

[ -z "${TAG:-}" ] || fatal "give TAG (a released tag) or COMMIT with VERSION (an unreleased build), not both"
case ${DRY_RUN:-} in
  '' | 0 | false) fatal "a COMMIT build is a dry run only: run it with DRY_RUN=true" ;;
esac
[[ ${COMMIT:-} =~ ^[0-9a-f]{40}$ ]] || fatal "COMMIT must be a full 40-hex commit sha, got '${COMMIT:-}'"
[[ ${VERSION:-} =~ ^[0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+$ ]] \
  || fatal "VERSION must be <upstream>-spare.<n> (e.g. 19.7.0-spare.1), got '${VERSION:-}'"

listed=0
git ls-remote --exit-code --tags "$remote" "refs/tags/v$VERSION" >/dev/null || listed=$?
case $listed in
  0) fatal "v$VERSION is already released: dry-run it with TAG=v$VERSION, or pick an unreleased VERSION" ;;
  2) ;;
  *) fatal "cannot list the tags of $remote (git ls-remote exited $listed)" ;;
esac
