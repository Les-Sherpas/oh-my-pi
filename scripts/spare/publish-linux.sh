#!/usr/bin/env bash
# Called only by the joined release lane. Pin the exact source and four Linux assets before making them visible to APT.
set -euo pipefail

fatal() { echo "FATAL: $*" >&2; exit 1; }
tag=${1:?usage: publish-linux.sh TAG SOURCE_SHA}
source=${2:?usage: publish-linux.sh TAG SOURCE_SHA}
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+)$ && $source =~ ^[0-9a-f]{40}$ ]] || fatal "invalid release tag or SHA"
version=${tag#v}
: "${GITHUB_OUTPUT:?missing workflow output path}"
tap_token=${HOMEBREW_TAP_TOKEN:?missing tap token}
unset HOMEBREW_TAP_TOKEN
bash scripts/spare/release-ref.sh current "$tag" "$source"
repo=Les-Sherpas/homebrew-tap
release="omp-$tag"
manifest=release-sha256.json
asset_names=(omp-linux-x64 omp-linux-arm64 "omp_${version}_amd64.deb" "omp_${version}_arm64.deb")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

gh() { GH_TOKEN=$tap_token command gh "$@"; }
assets() { gh release view "$release" --repo "$repo" --json assets; }
asset_digest() {
  jq -r --arg name "$1" '.assets[] | select(.name == $name) | if .state == "uploaded" then .digest // "pending" else .state end' <<<"$remote"
}
sha() { sha256sum "$1" | cut -d ' ' -f1; }

(cd linux-assets && sha256sum --check --strict SHA256SUMS)
# GitHub adds digests asynchronously but can leave a starter asset after a failed upload.
read_digests() {
  local name pending state
  for _ in {1..15}; do
    remote=$(assets)
    pending=false
    for name in "${asset_names[@]}" "$manifest"; do
      state=$(asset_digest "$name")
      case $state in
        "") ;;
        sha256:*) ;;
        pending) pending=true ;;
        starter) fatal "$release/$name is in GitHub's starter state; ask the release owner to remove only the empty starter record before rerunning failed jobs" ;;
        *) fatal "$release/$name has unexpected GitHub asset state or digest: $state" ;;
      esac
    done
    [ "$pending" = true ] || return 0
    sleep 2
  done
  fatal "$release still has assets without GitHub SHA-256 digests"
}

exists=true
if remote=$(assets 2>/dev/null); then
  read_digests
else
  exists=false
  remote='{"assets":[]}'
fi

record="$work/$manifest"
if [ -n "$(asset_digest "$manifest")" ]; then
  gh release download "$release" --repo "$repo" --dir "$work" --pattern "$manifest"
  [ "$(asset_digest "$manifest")" = "sha256:$(sha "$record")" ] || fatal "$manifest digest mismatch"
  jq -e --arg tag "$tag" --arg source "$source" \
    '.tag == $tag and .source == $source and (.sha256 | type == "object")' "$record" >/dev/null \
    || fatal "$release was not attested for $tag at $source"
else
  (cd linux-assets && sha256sum "${asset_names[@]}") | jq -Rn --arg tag "$tag" --arg source "$source" \
    '{tag:$tag, source:$source, sha256:([inputs | split("  ") | {(.[1]): .[0]}] | add)}' >"$record"
fi

# A successful rerun may reuse assets pinned by the same-source manifest (rebuilds need not be byte-identical).
# Never bless an unproven legacy asset unless it exactly matches the fresh, gated candidate. On partial uploads,
# rerun failed jobs to keep the original artifact, not all jobs with a potentially different build.
binaries=()
debs=()
for name in "${asset_names[@]}"; do
  expected=$(jq -er --arg name "$name" '.sha256[$name] | select(type == "string" and test("^[0-9a-f]{64}$"))' "$record") \
    || fatal "$manifest has no SHA-256 for $name"
  actual=$(asset_digest "$name")
  if [ -n "$actual" ]; then
    [ "$actual" = "sha256:$expected" ] || fatal "$release has different bytes for $name; versions are immutable"
  else
    [ "$(sha "linux-assets/$name")" = "$expected" ] || fatal "$name differs from the original build; rerun failed jobs using its artifacts"
    case $name in
      *.deb) debs+=("linux-assets/$name") ;;
      *) binaries+=("linux-assets/$name") ;;
    esac
  fi
done

if [ "$exists" = false ]; then
  gh release create "$release" --repo "$repo" --title "omp $version" \
    --notes "omp $version, built from https://github.com/Les-Sherpas/oh-my-pi/commit/$source"
fi
if [ -z "$(asset_digest "$manifest")" ]; then
  gh release upload "$release" "$record" --repo "$repo"
fi
# Binaries precede debs, including when gh uploads assets concurrently within one call.
if [ "${#binaries[@]}" -gt 0 ]; then
  gh release upload "$release" "${binaries[@]}" --repo "$repo"
fi
if [ "${#debs[@]}" -gt 0 ]; then
  gh release upload "$release" "${debs[@]}" --repo "$repo"
fi
read_digests
for name in "${asset_names[@]}"; do
  expected=$(jq -r --arg name "$name" '.sha256[$name]' "$record")
  [ "$(asset_digest "$name")" = "sha256:$expected" ] || fatal "uploaded $name does not match $manifest"
done
[ "$(asset_digest "$manifest")" = "sha256:$(sha "$record")" ] || fatal "uploaded $manifest digest mismatch"
printf 'x64_sha=%s\narm64_sha=%s\n' "$(jq -r '.sha256["omp-linux-x64"]' "$record")" \
  "$(jq -r '.sha256["omp-linux-arm64"]' "$record")" >>"$GITHUB_OUTPUT"
