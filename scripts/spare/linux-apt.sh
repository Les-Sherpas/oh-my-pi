#!/usr/bin/env bash
# Publishes the omp debs of one fork release to the apt repository https://apt.sherpas.com, suite `omp`
# (linux-apt.yaml, after linux-deb attached omp_<version>_{amd64,arm64}.deb to the tap release omp-<tag> of
# Les-Sherpas/homebrew-tap). Twins: the mimic repository's .woodpecker/scripts/linux-apt.sh (suite mimic, mimic-proxyd) and
# the overlord repository's (suite overlord, overlord, amd64 only): the same logic, only the suite, package, architectures,
# tag parsing and the release the debs come from differ; a change here belongs there too.
#
# The repository is the bucket APT_BUCKET (sherpas-apt, eu-west-3, private, served through CloudFront). Its pool/<suite>/
# holds the debs; this script syncs the pool down, adds the new debs, keeps the newest five versions per package and
# architecture, rebuilds the indexes (Packages, Packages.gz per architecture; Release), signs them (InRelease, and
# Release.gpg detached and armored), then publishes in an order that never leaves cached indexes pointing at a missing
# deb: the pool without --delete, dists/, a check, the invalidation (waited for), and only then the removal of the pruned
# debs from the pool. A deb already in the pool is replaced, so re-running for the same tag is harmless.
# Two publishes on the same suite at once can each upload indexes that lack the other's deb: after the dists upload the
# script reads back each architecture's Packages from the bucket and fails if the new deb is not listed (a lost race is
# then visible, and re-running the pipeline fixes it).
# Retention sorts versions with sort -V, which orders the fork's X.Y.Z-spare.N versions as dpkg does.
# Debs are immutable: a deb's name carries its package, version and architecture, so a publish never replaces one, and a
# deb of that name already in the pool with other content fails the run (a packaging change needs a new version). Only
# /dists is invalidated: no pool object changes under a cached index, and the pruned debs are removed only after it.
#   tag event  the pushed v<upstream>-spare.<n> tag; publishes.
#   manual     the TAG variable; publishes unless DRY_RUN is set (1): the pool is read and the indexes built and printed,
#              nothing is uploaded. Without TAG there is nothing to publish and the run succeeds.
# GH_APP_ID and GH_APP_PEM (gh_app_id, gh_app_pem) mint a 1 h installation token of the GitHub App
# les-sherpas-woodpecker-ci right before the download of the release's debs (Contents read on Les-Sherpas/homebrew-tap);
# the token reaches gh alone, and the key is unset once it is minted, before the AWS keys, gpg or apt-ftparchive come into
# play. APT_SIGNING_KEY (apt_signing_key) is the armored private key of the signing key, fingerprint below. APT_AWS_ACCESS_KEY_ID and APT_AWS_SECRET_ACCESS_KEY (apt_aws_access_key_id,
# apt_aws_secret_access_key) are the IAM user apt-publisher; APT_DISTRIBUTION_ID (apt_cloudfront_distribution_id) is the
# CloudFront distribution in front of the bucket. A secret held at the placeholder UNSET stops a publish before it
# uploads. A dry run still reads the pool, so it needs the AWS keys.
set -euo pipefail

publish=1
case ${CI_PIPELINE_EVENT:?} in
  tag) tag=${CI_COMMIT_TAG:?} ;;
  manual)
    tag=${TAG:-}
    case ${DRY_RUN:-} in '' | 0 | false) ;; *) publish=0 ;; esac
    [ -n "$tag" ] || { echo "no TAG: nothing to do (a manual run publishes the release named by TAG=v<upstream>-spare.<n>)"; exit 0; }
    ;;
  *) echo "FATAL: $CI_PIPELINE_EVENT is no event this ships on" >&2; exit 1 ;;
esac
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+-spare\.[0-9]+)$ ]] || { echo "FATAL: $tag is not a v<upstream>-spare.<n> tag" >&2; exit 1; }
version=${BASH_REMATCH[1]}

suite=omp
package=omp
arches="amd64 arm64"
signing_fpr=A6D2F762384B4A56BE2A6CD5AE031DE1B9198EFD
repo=Les-Sherpas/homebrew-tap
release="omp-$tag"
: "${GH_APP_ID:?the gh_app_id secret is empty}"
: "${GH_APP_PEM:?the gh_app_pem secret is empty}"
: "${APT_SIGNING_KEY:?the apt_signing_key secret is empty}"
: "${APT_AWS_ACCESS_KEY_ID:?the apt_aws_access_key_id secret is empty}"
: "${APT_AWS_SECRET_ACCESS_KEY:?the apt_aws_secret_access_key secret is empty}"
: "${APT_DISTRIBUTION_ID:?the apt_cloudfront_distribution_id secret is empty}"
: "${APT_BUCKET:?APT_BUCKET is empty}"
if [ "$publish" = 1 ]; then
  for secret in APT_SIGNING_KEY APT_AWS_ACCESS_KEY_ID APT_AWS_SECRET_ACCESS_KEY APT_DISTRIBUTION_ID; do
    [ "${!secret}" != UNSET ] || { echo "FATAL: the ${secret} secret is the placeholder UNSET: nothing was published" >&2; exit 1; }
  done
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
. scripts/spare/linux-gh.sh
# Minted right before the download; gh gets it per call, nothing else sees it.
app_token=$(bash scripts/spare/gh-app-token.sh "$repo")
unset GH_APP_ID GH_APP_PEM
gh() { GH_TOKEN=$app_token command gh "$@"; }
mkdir -p "$work/debs"
# `gh release download --pattern` fails when nothing matches: the debs are looked up in the listing first, then fetched by name.
assets="$(gh release view "$release" --repo "$repo" --json assets --jq '.assets[].name')"
for arch in $arches; do
  deb="${package}_${version}_${arch}.deb"
  printf '%s\n' "$assets" | grep -qxF -- "$deb" \
    || { echo "FATAL: release $release of $repo lacks $deb: .woodpecker/linux-deb.yaml did not attach it; re-run it (manual, TAG=$tag)" >&2; exit 1; }
  gh release download "$release" --repo "$repo" --dir "$work/debs" --pattern "$deb"
done
unset -f gh
unset app_token
for arch in $arches; do
  deb="$work/debs/${package}_${version}_${arch}.deb"
  [ -s "$deb" ] || { echo "FATAL: ${package}_${version}_${arch}.deb of $release is empty" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Package)" = "$package" ] || { echo "FATAL: $deb is not $package" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Version)" = "$version" ] || { echo "FATAL: $deb is not version $version" >&2; exit 1; }
  [ "$(dpkg-deb -f "$deb" Architecture)" = "$arch" ] || { echo "FATAL: $deb is not $arch" >&2; exit 1; }
done

export AWS_ACCESS_KEY_ID=$APT_AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$APT_AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=eu-west-3

# The signing key: imported into a throwaway keyring, and only when it is the one the servers trust.
export GNUPGHOME="$work/gnupg"
mkdir -m 0700 "$GNUPGHOME"
printf '%s\n' "$APT_SIGNING_KEY" | gpg --batch --quiet --import
fpr="$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')"
[ "$fpr" = "$signing_fpr" ] || { echo "FATAL: the signing key is $fpr, not $signing_fpr" >&2; exit 1; }

# The pool: what the bucket holds, plus the new debs. A deb of a name already there must be the same bytes.
sha() { sha256sum "$1" | awk '{ print $1 }'; }
apt_root="$work/apt"
pool="$apt_root/pool/$suite"
mkdir -p "$pool"
aws s3 sync --no-progress "s3://$APT_BUCKET/pool/$suite/" "$pool/"
for deb in "$work/debs/"*.deb; do
  name="$(basename "$deb")"
  if [ -e "$pool/$name" ] && [ "$(sha "$pool/$name")" != "$(sha "$deb")" ]; then
    echo "FATAL: $name is in s3://$APT_BUCKET/pool/$suite/ with other content: debs are immutable, a packaging change needs a new version" >&2
    exit 1
  fi
  cp "$deb" "$pool/"
done

# Retention: the newest five versions of each package and architecture stay, and so does every deb of the version being
# published, so a backfilled older tag keeps its own. The rest leave the local pool now and the bucket after the publish;
# their names go to $work/pruned, NUL-separated.
inventory="$work/inventory"
: > "$inventory"
for deb in "$pool"/*.deb; do
  printf '%s\t%s\t%s\t%s\n' "$(dpkg-deb -f "$deb" Package)" "$(dpkg-deb -f "$deb" Architecture)" \
    "$(dpkg-deb -f "$deb" Version)" "$(basename "$deb")" >> "$inventory"
done
pruned="$work/pruned"
: > "$pruned"
prev="" rank=0
while IFS=$'\t' read -r pkg arch ver name; do
  if [ "$pkg $arch" != "$prev" ]; then prev="$pkg $arch" rank=0; fi
  rank=$((rank + 1))
  if [ "$rank" -gt 5 ] && [ "$ver" != "$version" ]; then
    rm -f -- "$pool/$name"
    printf '%s\0' "$name" >> "$pruned"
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
gpg --batch --yes --local-user "$fpr" --clearsign -o "dists/$suite/InRelease" "dists/$suite/Release"
gpg --batch --yes --local-user "$fpr" --armor --detach-sign -o "dists/$suite/Release.gpg" "dists/$suite/Release"
gpg --batch --verify "dists/$suite/InRelease"
gpg --batch --verify "dists/$suite/Release.gpg" "dists/$suite/Release"
echo "== dists/$suite/Release"
cat "dists/$suite/Release"
echo "== pool/$suite"
ls -l "pool/$suite"

if [ "$publish" = 0 ]; then
  echo "dry run: the indexes of $tag are built and signed, nothing uploaded"
  exit 0
fi
# The pool first, without --delete: a client that reads the new indexes finds their debs already there, and the old
# indexes still cached by CloudFront keep finding theirs.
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
# Only now, with no cached index naming them, do the debs pruned above leave the bucket: exactly those keys, so a deb a
# concurrent publish added survives.
while IFS= read -r -d '' name; do
  aws s3 rm --no-progress "s3://$APT_BUCKET/pool/$suite/$name"
done < "$pruned"
echo "published $package $version to $suite"
