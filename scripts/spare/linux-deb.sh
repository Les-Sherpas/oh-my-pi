#!/usr/bin/env bash
# Packages the Linux omp binaries of one fork release as omp_<version>_{amd64,arm64}.deb and attaches binaries and debs
# to the release `omp-<tag>` of Les-Sherpas/homebrew-tap, creating it when missing (.github/workflows/fork-release.yml,
# job linux). The
# binaries are the ones linux-build.sh built from the tag's tree into release-tree/dist/spare/<version>/, checked against
# that build's SHA256SUMS; a binary the release already holds (an earlier run) is packaged instead, so the debs always
# carry what the release serves (a rebuild is not byte-identical). Nothing here waits for the darwin build: fork-release.yml's
# darwin job runs after it and takes the Linux sha256 for the formula from the release. The package is
# scripts/spare/nfpm.yaml, taken from this pipeline's own checkout (never the tag's tree); nfpm pinned below.
# The Woodpecker pipeline .woodpecker/linux-apt.yaml (linux-apt.sh) publishes the debs this attaches to the apt
# repository. The Debian version is the fork version as is (19.4.9-spare.2), see nfpm.yaml.
#   tag event  the pushed v<upstream>-spare.<n> tag.
#   manual     the TAG variable selects the release built, packaged and attached to; the checkout is the branch the run
#              started on. Without TAG there is nothing to do and the run succeeds. DRY_RUN=1 builds and checks the
#              debs in dist/, and attaches nothing. COMMIT with VERSION (linux-release-tree.sh) packages the unreleased
#              v$VERSION that commit built, always as a dry run, without reading the tap release.
# Binaries and debs are immutable per version: a re-run attaches only what is missing, and a deb of the same name with
# other content fails the run.
# The tap token, HOMEBREW_TAP_TOKEN (a PAT scoped to the tap, secret of the `release` environment), reaches gh alone
# (never the environment nfpm runs in) and leaves the environment once read; it reads and creates the release, and
# uploads the missing assets.
set -euo pipefail

publish=1
commit_build=0
case ${CI_PIPELINE_EVENT:?} in
  tag) tag=${CI_COMMIT_TAG:?} ;;
  manual)
    tag=${TAG:-}
    case ${DRY_RUN:-} in '' | 0 | false) ;; *) publish=0 ;; esac
    if [ -n "${COMMIT:-}" ]; then
      tag=v${VERSION:?}
      publish=0
      commit_build=1
    fi
    [ -n "$tag" ] || { echo "no TAG: nothing to do (a manual run packages the release named by TAG=v<upstream>-spare.<n>)"; exit 0; }
    ;;
  *) echo "FATAL: $CI_PIPELINE_EVENT is no event this ships on" >&2; exit 1 ;;
esac
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+)$ ]] || { echo "FATAL: $tag is not a v<upstream>-spare.<n> tag" >&2; exit 1; }
version=${BASH_REMATCH[1]}
repo=Les-Sherpas/homebrew-tap
release="omp-$tag"

top=$PWD

# A COMMIT build's version is unreleased: it packages what this run built, reads no tap release and gets no tap token.
if [ "$commit_build" = 1 ]; then
  release_exists=0
  assets=""
else
  . scripts/spare/linux-gh.sh
  # Taken right before the gh calls; gh gets it per call, nothing else sees it.
  if [ -z "${HOMEBREW_TAP_TOKEN:-}" ]; then
    echo "FATAL: no tap token: HOMEBREW_TAP_TOKEN (secret of the release environment) is empty" >&2
    exit 1
  fi
  tap_token=$HOMEBREW_TAP_TOKEN
  unset HOMEBREW_TAP_TOKEN
  gh() { GH_TOKEN=$tap_token command gh "$@"; }

  # The release may not exist yet: this workflow creates it (at the end, unless DRY_RUN).
  if gh release view "$release" --repo "$repo" >/dev/null 2>&1; then
    release_exists=1
    # `gh release download --pattern` fails when nothing matches, so the assets are listed first and downloaded by name.
    assets="$(gh release view "$release" --repo "$repo" --json assets --jq '.assets[].name')"
  else
    release_exists=0
    assets=""
  fi
fi
has_asset() { printf '%s\n' "$assets" | grep -qxF -- "$1"; }

built="$top/release-tree/dist/spare/$version"
(cd "$built" && sha256sum --check --strict SHA256SUMS)
rm -rf bin dist stage-* attached && mkdir bin dist attached
binaries_to_upload=()
for asset in omp-linux-x64 omp-linux-arm64; do
  if has_asset "$asset"; then
    gh release download "$release" --repo "$repo" --dir bin --pattern "$asset"
    echo "$asset is attached to $release already: packaging the attached binary, not this run's build"
  else
    cp "$built/$asset" "bin/$asset"
    binaries_to_upload+=("bin/$asset")
  fi
  [ -s "bin/$asset" ] || { echo "FATAL: bin/$asset is empty" >&2; exit 1; }
done

# nfpm, pinned and checksummed (goreleaser/nfpm v2.49.1). No root: it packs files, it installs nothing.
nfpm_version=2.49.1
case "$(uname -m)" in
  aarch64 | arm64) nfpm_arch=arm64; nfpm_sum=c28f963b7fca909f4cd26d2b3b0103bd091dcf528850e82bda9beb6ffd610a6d ;;
  x86_64) nfpm_arch=x86_64; nfpm_sum=381db5efc5b65219f14b91aae0493577191ac399d1108abd5d1387a6ff900dd6 ;;
  *) echo "FATAL: no pinned nfpm for $(uname -m)" >&2; exit 1 ;;
esac
nfpm_tools="$(mktemp -d)"
trap 'rm -rf "$nfpm_tools"' EXIT
curl -fsSLo "$nfpm_tools/nfpm.tar.gz" \
  "https://github.com/goreleaser/nfpm/releases/download/v${nfpm_version}/nfpm_${nfpm_version}_Linux_${nfpm_arch}.tar.gz"
echo "$nfpm_sum  $nfpm_tools/nfpm.tar.gz" | sha256sum --check --strict
tar -xzf "$nfpm_tools/nfpm.tar.gz" -C "$nfpm_tools" nfpm
export PATH="$nfpm_tools:$PATH"

# Reproducible debs: nfpm stamps every file and archive entry with SOURCE_DATE_EPOCH, so a rebuild of the same packaging
# is byte-identical. That is what lets a re-run recognise a deb already attached (see the immutability check below).
export SOURCE_DATE_EPOCH=1767225600

# Debian architecture -> the asset's name for it.
declare -A asset_of=([amd64]=omp-linux-x64 [arm64]=omp-linux-arm64)
arches="amd64 arm64"
for arch in $arches; do
  deb="omp_${version}_${arch}.deb"
  # nfpm reads `omp` and LICENSE from its working directory.
  stage="$top/stage-$arch"
  mkdir "$stage"
  cp "bin/${asset_of[$arch]}" "$stage/omp"
  cp LICENSE "$stage/LICENSE"
  (cd "$stage" && VERSION="$version" DEB_ARCH="$arch" \
    nfpm package --config "$top/scripts/spare/nfpm.yaml" --packager deb --target "$top/dist/$deb")
  [ "$(dpkg-deb -f "dist/$deb" Package)" = omp ] || { echo "FATAL: $deb is not omp" >&2; exit 1; }
  [ "$(dpkg-deb -f "dist/$deb" Version)" = "$version" ] || { echo "FATAL: $deb has the wrong version" >&2; exit 1; }
  [ "$(dpkg-deb -f "dist/$deb" Architecture)" = "$arch" ] || { echo "FATAL: $deb has the wrong architecture" >&2; exit 1; }
  echo "== $deb"
  dpkg-deb -c "dist/$deb"
done

# Debs are immutable per version. A deb of that name already attached is the one built here (a re-run, nothing to do) or
# a different one, which fails: a packaging change needs a new version.
sha() { sha256sum "$1" | awk '{ print $1 }'; }
to_upload=()
for arch in $arches; do
  deb="omp_${version}_${arch}.deb"
  if ! has_asset "$deb"; then
    to_upload+=("dist/$deb")
    continue
  fi
  gh release download "$release" --repo "$repo" --dir attached --pattern "$deb"
  if [ "$(sha "attached/$deb")" = "$(sha "dist/$deb")" ]; then
    echo "$deb is attached already, identical: nothing to upload for it"
  else
    echo "FATAL: $deb is attached to $release with other content: debs are immutable, a packaging change needs a new version" >&2
    exit 1
  fi
done

if [ "$publish" = 0 ]; then
  echo "dry run: the binaries and debs of $tag are built and compared, nothing attached"
  exit 0
fi
if [ "$release_exists" = 0 ]; then
  gh release create "$release" --repo "$repo" --title "omp $version" \
    --notes "omp $version, built from https://github.com/Les-Sherpas/oh-my-pi/releases/tag/$tag"
fi
# Binaries before debs, so the release never holds a deb whose binary it lacks.
if [ "${#binaries_to_upload[@]}" -gt 0 ]; then
  gh release upload "$release" "${binaries_to_upload[@]}" --repo "$repo"
fi
if [ "${#to_upload[@]}" -gt 0 ]; then
  gh release upload "$release" "${to_upload[@]}" --repo "$repo"
fi
