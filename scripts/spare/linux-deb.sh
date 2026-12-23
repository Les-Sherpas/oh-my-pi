#!/usr/bin/env bash
# Packages the verified Linux build into a local staging directory. Never reads or writes a release.
set -euo pipefail

version=${1:?usage: linux-deb.sh VERSION}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+$ ]] || { echo "FATAL: invalid fork version $version" >&2; exit 1; }
top=$PWD
built="$top/release-tree/dist/spare/$version"
(cd "$built" && sha256sum --check --strict SHA256SUMS)
mkdir linux-assets
for binary in omp-linux-x64 omp-linux-arm64; do
  [ -s "$built/$binary" ] || { echo "FATAL: missing build $binary" >&2; exit 1; }
  ln "$built/$binary" "linux-assets/$binary"
done

# nfpm, pinned and checksummed (goreleaser/nfpm v2.49.1). No root: it packs files, it installs nothing.
nfpm_version=2.49.1
case "$(uname -m)" in
  aarch64 | arm64) nfpm_arch=arm64; nfpm_sum=c28f963b7fca909f4cd26d2b3b0103bd091dcf528850e82bda9beb6ffd610a6d ;;
  x86_64) nfpm_arch=x86_64; nfpm_sum=381db5efc5b65219f14b91aae0493577191ac399d1108abd5d1387a6ff900dd6 ;;
  *) echo "FATAL: no pinned nfpm for $(uname -m)" >&2; exit 1 ;;
esac
work=$(mktemp -d "$top/.linux-deb.XXXXXX")
trap 'rm -rf "$work"' EXIT
curl -fsSLo "$work/nfpm.tar.gz" \
  "https://github.com/goreleaser/nfpm/releases/download/v${nfpm_version}/nfpm_${nfpm_version}_Linux_${nfpm_arch}.tar.gz"
echo "$nfpm_sum  $work/nfpm.tar.gz" | sha256sum --check --strict
tar -xzf "$work/nfpm.tar.gz" -C "$work" nfpm

# nfpm timestamps file and archive entries so repackaging the same binary is byte-identical.
export SOURCE_DATE_EPOCH=1767225600
declare -A asset_of=([amd64]=omp-linux-x64 [arm64]=omp-linux-arm64)
for arch in amd64 arm64; do
  deb="$top/linux-assets/omp_${version}_${arch}.deb"
  stage="$work/$arch"
  mkdir "$stage"
  ln "$top/linux-assets/${asset_of[$arch]}" "$stage/omp"
  ln "$top/LICENSE" "$stage/LICENSE"
  (cd "$stage" && VERSION="$version" DEB_ARCH="$arch" \
    "$work/nfpm" package --config "$top/scripts/spare/nfpm.yaml" --packager deb --target "$deb")
  [ "$(dpkg-deb -f "$deb" Package)" = omp ] || { echo "FATAL: $deb is not omp" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Version)" = "$version" ] || { echo "FATAL: $deb has the wrong version" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Architecture)" = "$arch" ] || { echo "FATAL: $deb has the wrong architecture" >&2; exit 1; }
  dpkg-deb -c "$deb"
done
(cd linux-assets && sha256sum omp-* omp_*.deb >SHA256SUMS)
