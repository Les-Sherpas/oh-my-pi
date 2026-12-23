#!/usr/bin/env bash
# Publishes the omp debs of one fork release to the apt repository https://apt.sherpas.com, suite `omp`: the Woodpecker
# tag pipeline .woodpecker/linux-apt.yaml. The publish-linux job of GitHub Actions' fork-release.yml attaches the
# release-sha256.json intent and both debs to the tap release omp-<tag> of Les-Sherpas/homebrew-tap. This script
# requires the intent to attest to this exact tag and commit, and verifies both GitHub asset digests and the
# downloaded contents before asking for AWS credentials. GitHub-hosted runners
# cannot reach the credential broker, which serves the tailnet alone, so the apt publish runs on a Woodpecker agent.
# Related publishers: mimic's .woodpecker/scripts/linux-apt.sh and overlord's scripts/ci/linux-apt.sh.
#
# The repository is the bucket APT_BUCKET (sherpas-apt, eu-west-3, private, served through CloudFront). Its pool/<suite>/
# holds immutable debs. The indexes list the newest five versions per package and architecture plus the published tag.
# This script uploads the pool before the signed indexes, checks both indexes, then waits for /dists invalidation.
# Concurrent publishes can replace each other's indexes: the read-back detects a missing new deb at that point, but
# another publish can still replace the indexes later. Never delete remote pool objects here: an overlapping backfill
# can publish an index that names an old deb even after the invalidation completes.
# Retention sorts versions with sort -V, which orders the fork's X.Y.Z-spare.N versions as dpkg does.
# A deb already in the pool with the same name must have the same bytes; changed content needs a new version.
# It runs on the pushed v<upstream>-spare.<n> tag alone: the broker signs only for a tag pipeline, and only a tag that
# points at a commit of les-sherpas (CI_COMMIT_TAG and CI_COMMIT_SHA, which `sesame apt-sign` sends). The tag starts this
# pipeline and fork-release.yml at once. Unless the release already holds matching intent and both complete debs, it
# waits for that tag and commit's push publish-linux job, then waits for the debs' digests. A restart can also use
# matching proof attached by a protected manual backfill (fork-release.yml, DRY_RUN=false).
# The credential broker (SESAME_URL, SESAME_HANDLE: the sesame_client_publish secret, client oh-my-pi:publish, exposed on
# tag events only) mints a 1 h installation
# token with Contents read on Les-Sherpas/homebrew-tap right before the wait and the download, which reaches gh alone;
# then <= 1 h credentials of the AWS role apt-publisher; and its signing oracle (`sesame apt-sign`) signs Release with the
# apt key (fingerprint below), which never leaves the broker. The handle leaves the environment once the AWS credentials
# are fetched and is passed to the oracle call alone. The oracle's InRelease and Release.gpg are checked against the
# pinned public key .woodpecker/sherpas-apt.asc (the one the servers trust) before anything is uploaded, and InRelease
# must carry exactly the Release built here.
# APT_DISTRIBUTION_ID (apt_cloudfront_distribution_id) is the CloudFront distribution in front of the bucket; held at the
# placeholder UNSET it stops a publish before it uploads.
set -euo pipefail

[ "${CI_PIPELINE_EVENT:?}" = tag ] || { echo "FATAL: $CI_PIPELINE_EVENT is no event this ships on: only a tag pipeline publishes (restart the tag's pipeline)" >&2; exit 1; }
tag=${CI_COMMIT_TAG:?}
source_sha=${CI_COMMIT_SHA:?}
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+)$ ]] || { echo "FATAL: $tag is not a v<upstream>-spare.<n> tag" >&2; exit 1; }
version=${BASH_REMATCH[1]}
[[ $source_sha =~ ^[0-9a-f]{40}$ ]] || { echo "FATAL: CI_COMMIT_SHA must be a full Git commit SHA" >&2; exit 1; }

suite=omp
package=omp
arches="amd64 arm64"
signing_fpr=A6D2F762384B4A56BE2A6CD5AE031DE1B9198EFD
repo=Les-Sherpas/homebrew-tap
release="omp-$tag"
sesame=${CI_WORKSPACE:?}/.sesame/sesame
: "${SESAME_HANDLE:?the sesame_client_publish secret is empty}"
: "${APT_DISTRIBUTION_ID:?the apt_cloudfront_distribution_id secret is empty}"
: "${APT_BUCKET:?APT_BUCKET is empty}"
[ "$APT_DISTRIBUTION_ID" != UNSET ] || { echo "FATAL: the apt_cloudfront_distribution_id secret is the placeholder UNSET: nothing was published" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
. scripts/spare/linux-gh.sh
# gh gets the tap token per call, nothing else sees it. It is minted again after the wait for the job, which can outlast
# the token's hour.
app_token=$("$sesame" mint "$repo")
gh() { env -u SESAME_HANDLE GH_TOKEN="$app_token" gh "$@"; }
intent_name=release-sha256.json
# A release, its intent, and GitHub's deb digests can all be pending. Contradictory intent or digests are fatal,
# never a reason to fall back to accepting names alone or to wait for an immutable asset to change.
publication_ready() {
  local assets intent digests arch name digest expected_var pending=0
  assets="$(gh release view "$release" --repo "$repo" --json assets 2>/dev/null)" || return 1
  jq -e --arg name "$intent_name" 'any(.assets[]; .name == $name and .state == "uploaded")' \
    <<<"$assets" >/dev/null || return 1
  intent="$(gh release download "$release" --repo "$repo" --pattern "$intent_name" --output -)" || return 1
  digests="$(jq -ers --arg source "$source_sha" --arg tag "$tag" --arg prefix "${package}_${version}_" '
    def sha256: type == "string" and test("\\A[0-9a-f]{64}\\z");
    select(length == 1) | .[0] | select(.source == $source and .tag == $tag)
    | [.sha256[$prefix + "amd64.deb"], .sha256[$prefix + "arm64.deb"]]
    | select(all(.[]; sha256)) | join(" ")
  ' <<<"$intent")" \
    || { echo "FATAL: $intent_name of $release does not attest $tag at $source_sha with both deb SHA-256 digests" >&2; exit 1; }
  read -r expected_amd64 expected_arm64 <<<"$digests"
  for arch in $arches; do
    name="${package}_${version}_${arch}.deb"
    expected_var="expected_$arch"
    digest="$(jq -r --arg name "$name" '.assets[] | select(.name == $name and .state == "uploaded") | .digest // empty' \
      <<<"$assets")" || return 1
    if [ -z "$digest" ]; then
      pending=1
    elif [ "$digest" != "sha256:${!expected_var}" ]; then
      echo "FATAL: $name on $release has a GitHub asset digest that does not match $intent_name" >&2
      exit 1
    fi
  done
  return "$pending"
}

if ! publication_ready; then
  unset app_token
  env -u SESAME_HANDLE -u GH_TOKEN -u GITHUB_TOKEN bash scripts/spare/linux-apt-wait.sh "$tag" "$source_sha"
  app_token=$("$sesame" mint "$repo")
  # GitHub computes asset digests asynchronously, even after the publication job completed.
  for ((attempt=1;;attempt++)); do
    publication_ready && break
    if [ "$attempt" -eq 10 ]; then
      echo "FATAL: $release of $repo lacks $intent_name or both complete debs and their SHA-256 digests: run fork-release.yml with TAG=$tag DRY_RUN=false, then restart this tag pipeline" >&2
      exit 1
    fi
    sleep 30
  done
fi
debs="$work/debs"
mkdir -p "$debs"
for arch in $arches; do
  name="${package}_${version}_${arch}.deb"
  expected_var="expected_$arch"
  gh release download "$release" --repo "$repo" --dir "$debs" --pattern "$name"
  [ "$(sha256sum "$debs/$name" | awk '{ print $1 }')" = "${!expected_var}" ] \
    || { echo "FATAL: $name downloaded from $release does not match the SHA-256 digest in $intent_name" >&2; exit 1; }
done
unset -f gh
unset app_token
for arch in $arches; do
  deb="$debs/${package}_${version}_${arch}.deb"
  [ "$(dpkg-deb -f "$deb" Package)" = "$package" ] || { echo "FATAL: $deb is not $package" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Version)" = "$version" ] || { echo "FATAL: $deb is not version $version" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Architecture)" = "$arch" ] || { echo "FATAL: $deb is not $arch" >&2; exit 1; }
done

aws_env=$("$sesame" aws apt-publisher --export)
eval "$aws_env"
unset aws_env
export AWS_DEFAULT_REGION=eu-west-3
# The handle leaves the environment before apt-ftparchive and the uploads; the oracle call alone gets it.
handle=$SESAME_HANDLE
unset SESAME_HANDLE

# The public key the servers trust, alone in a throwaway keyring: the oracle's signatures are verified against it.
export GNUPGHOME="$work/gnupg"
mkdir -m 0700 "$GNUPGHOME"
gpg --batch --quiet --import .woodpecker/sherpas-apt.asc
fpr="$(gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')"
[ "$fpr" = "$signing_fpr" ] || { echo "FATAL: .woodpecker/sherpas-apt.asc is $fpr, not $signing_fpr" >&2; exit 1; }
# Prints the primary-key fingerprint of each valid signature gpg reports for its arguments; fails on a bad one.
signers() { gpg --batch --status-fd 1 "$@" 2>/dev/null | awk '$1 == "[GNUPG:]" && $2 == "VALIDSIG" { print $12 }'; }

# The pool: what the bucket holds, plus the new debs. A deb of a name already there must be the same bytes.
sha() { sha256sum "$1" | awk '{ print $1 }'; }
apt_root="$work/apt"
pool="$apt_root/pool/$suite"
mkdir -p "$pool"
aws s3 sync --no-progress "s3://$APT_BUCKET/pool/$suite/" "$pool/"
for arch in $arches; do
  name="${package}_${version}_${arch}.deb"
  deb="$debs/$name"
  if [ -e "$pool/$name" ] && [ "$(sha "$pool/$name")" != "$(sha "$deb")" ]; then
    echo "FATAL: $name is in s3://$APT_BUCKET/pool/$suite/ with other content: debs are immutable, a packaging change needs a new version" >&2
    exit 1
  fi
  cp "$deb" "$pool/"
done

# Index retention: prune only the local copy. Always keep the published version so a backfilled older tag is indexed.
inventory="$work/inventory"
: > "$inventory"
for deb in "$pool"/*.deb; do
  printf '%s\t%s\t%s\t%s\n' "$(dpkg-deb -f "$deb" Package)" "$(dpkg-deb -f "$deb" Architecture)" \
    "$(dpkg-deb -f "$deb" Version)" "$(basename "$deb")" >> "$inventory"
done
prev="" rank=0
while IFS=$'\t' read -r pkg arch ver name; do
  if [ "$pkg $arch" != "$prev" ]; then prev="$pkg $arch" rank=0; fi
  rank=$((rank + 1))
  if [ "$rank" -gt 5 ] && [ "$ver" != "$version" ]; then
    rm -f -- "$pool/$name"
  fi
done < <(sort -t$'\t' -k1,1 -k2,2 -k3,3Vr "$inventory")

# Indexes. apt-ftparchive --arch does not filter the pool, so each architecture's Packages is built from a staging tree
# holding that architecture's debs under the same pool path (hard links; the Filename field stays pool/<suite>/...).
cd "$apt_root"
for arch in $arches; do
  stage="$work/stage-$arch"
  mkdir -p "$stage/pool/$suite"
  for deb in "$pool"/*.deb; do
    if [ "$(dpkg-deb -f "$deb" Architecture)" = "$arch" ]; then ln "$deb" "$stage/pool/$suite/"; fi
  done
  dir="dists/$suite/main/binary-$arch"
  mkdir -p "$dir"
  (cd "$stage" && apt-ftparchive packages "pool/$suite") > "$dir/Packages"
  gzip -9 -n -c "$dir/Packages" > "$dir/Packages.gz"
done

# Release lists the indexes' hashes, so it is written after them and outside the tree it hashes.
(
  cd "dists/$suite"
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="Les Sherpas" \
    -o APT::FTPArchive::Release::Label="Les Sherpas $suite" \
    -o APT::FTPArchive::Release::Suite="$suite" \
    -o APT::FTPArchive::Release::Codename="$suite" \
    -o APT::FTPArchive::Release::Architectures="$arches" \
    -o APT::FTPArchive::Release::Components=main \
    release . > "$work/Release"
)
mv "$work/Release" "dists/$suite/Release"
# The broker signs, only once it has checked on GitHub that the tag points at CI_COMMIT_SHA on les-sherpas; the private
# key never reaches this step.
SESAME_HANDLE=$handle "$sesame" apt-sign apt-signing-key --release "dists/$suite/Release" \
  --inrelease "dists/$suite/InRelease" --release-gpg "dists/$suite/Release.gpg"
unset handle
[ "$(signers --verify "dists/$suite/Release.gpg" "dists/$suite/Release")" = "$signing_fpr" ] \
  || { echo "FATAL: Release.gpg from the oracle is not a valid signature of Release by $signing_fpr" >&2; exit 1; }
[ "$(signers --yes -o "$work/InRelease.text" --decrypt "dists/$suite/InRelease")" = "$signing_fpr" ] \
  || { echo "FATAL: InRelease from the oracle is not validly signed by $signing_fpr" >&2; exit 1; }
cmp -s "$work/InRelease.text" "dists/$suite/Release" \
  || { echo "FATAL: InRelease from the oracle does not carry the Release built here" >&2; exit 1; }
echo "== dists/$suite/Release"
cat "dists/$suite/Release"
echo "== pool/$suite"
ls -l "pool/$suite"

# Publish the pool first, without --delete: new, cached, and overlapping backfill indexes must all resolve.
aws s3 sync --no-progress "pool/$suite/" "s3://$APT_BUCKET/pool/$suite/"
aws s3 sync --no-progress "dists/$suite/" "s3://$APT_BUCKET/dists/$suite/" --delete
# Another publish may have uploaded its own indexes in between: the bucket must list the new debs.
for arch in $arches; do
  listed="$work/listed-$arch"
  aws s3 cp --no-progress "s3://$APT_BUCKET/dists/$suite/main/binary-$arch/Packages" "$listed"
  awk -v RS= -v FS='\n' -v p="$package" -v v="$version" -v a="$arch" '
    { p_ok = v_ok = a_ok = 0
      for (i = 1; i <= NF; i++) {
        if ($i == "Package: " p) p_ok = 1
        if ($i == "Version: " v) v_ok = 1
        if ($i == "Architecture: " a) a_ok = 1
      }
      if (p_ok && v_ok && a_ok) found = 1 }
    END { exit !found }' "$listed" \
    || { echo "FATAL: $package $version ($arch) is not in s3://$APT_BUCKET/dists/$suite/main/binary-$arch/Packages: another publish overwrote the indexes; re-run this pipeline" >&2; exit 1; }
done
invalidation="$(aws cloudfront create-invalidation --distribution-id "$APT_DISTRIBUTION_ID" --paths "/dists/$suite/*" \
  --query Invalidation.Id --output text)"
aws cloudfront wait invalidation-completed --distribution-id "$APT_DISTRIBUTION_ID" --id "$invalidation"
echo "published $package $version to $suite"
