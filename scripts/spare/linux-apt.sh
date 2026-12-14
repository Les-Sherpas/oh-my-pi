#!/usr/bin/env bash
# Publishes the omp debs of one fork release to the apt repository https://apt.sherpas.com, suite `omp`: the Woodpecker
# pipeline .woodpecker/linux-apt.yaml, on the release tag and on manual runs. The debs are built on GitHub Actions
# (.github/workflows/fork-release.yml, job linux: linux-deb.sh attaches omp_<version>_{amd64,arm64}.deb to the tap
# release omp-<tag> of Les-Sherpas/homebrew-tap); this script downloads them from that release. GitHub-hosted runners
# cannot reach the credential broker, which serves the tailnet alone, so the apt publish runs on a Woodpecker agent.
# Twins: the mimic repository's .woodpecker/scripts/linux-apt.sh (suite mimic, mimic-proxyd) and the overlord repository's
# (suite overlord, overlord, amd64 only): the same logic, only the suite, package, architectures, tag parsing and the
# release the debs come from differ; a change to the publish belongs there too.
#
# The repository is the bucket APT_BUCKET (sherpas-apt, eu-west-3, private, served through CloudFront). Its pool/<suite>/
# holds the debs; this script syncs the pool down, adds the new debs, keeps the newest five versions per package and
# architecture, rebuilds the indexes (Packages, Packages.gz per architecture; Release), has them signed (InRelease, and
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
#   tag event  the pushed v<upstream>-spare.<n> tag; publishes. The tag starts this pipeline and fork-release.yml at once,
#              so it waits (up to DEB_WAIT_MINUTES, 40, at most 45 so the tap token minted before the wait still
#              serves the download) until the release holds both debs, fully uploaded and with their sha256 computed.
#   manual     the TAG variable; publishes unless DRY_RUN is set (1): the debs are downloaded, the pool read, and the
#              indexes built, signed and printed; nothing is uploaded. It does not wait: the release must hold the debs
#              (backfill them first with fork-release.yml, DRY_RUN=false). Without TAG there is nothing to publish and the
#              run succeeds (a manual run also runs check.yaml).
# The credential broker (SESAME_URL, SESAME_HANDLE: the sesame_client secret, client oh-my-pi) mints a 1 h installation
# token with Contents read on Les-Sherpas/homebrew-tap right before the wait and the download, which reaches gh alone;
# then <= 1 h credentials of the AWS role apt-publisher; and its signing oracle (`sesame apt-sign`) signs Release with the
# apt key (fingerprint below), which never leaves the broker. The handle leaves the environment once the AWS credentials
# are fetched and is passed to the oracle call alone. The oracle's InRelease and Release.gpg are checked against the
# pinned public key .woodpecker/sherpas-apt.asc (the one the servers trust) before anything is uploaded, and InRelease
# must carry exactly the Release built here.
# APT_DISTRIBUTION_ID (apt_cloudfront_distribution_id) is the CloudFront distribution in front of the bucket; held at the
# placeholder UNSET it stops a publish before it uploads. A dry run still reads the pool, so it needs the AWS role.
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
sesame=${CI_WORKSPACE:?}/.sesame/sesame
: "${SESAME_HANDLE:?the sesame_client secret is empty}"
: "${APT_DISTRIBUTION_ID:?the apt_cloudfront_distribution_id secret is empty}"
: "${APT_BUCKET:?APT_BUCKET is empty}"
if [ "$publish" = 1 ]; then
  [ "$APT_DISTRIBUTION_ID" != UNSET ] || { echo "FATAL: the apt_cloudfront_distribution_id secret is the placeholder UNSET: nothing was published" >&2; exit 1; }
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
. scripts/spare/linux-gh.sh
# Minted right before the wait and the download; gh gets it per call, nothing else sees it. The wait stays well inside
# the token's hour.
app_token=$("$sesame" mint "$repo")
gh() { GH_TOKEN=$app_token command gh "$@"; }
# Each asset as "<name> <sha256>" once the release holds it fully uploaded and GitHub has computed its digest (which it
# does asynchronously); the release may not exist yet.
uploaded() {
  gh release view "$release" --repo "$repo" --json assets \
    --jq '.assets[] | select(.state == "uploaded" and .digest != null) | "\(.name) \(.digest | sub("^sha256:"; ""))"' \
    2>/dev/null || true
}
wanted=""
for arch in $arches; do wanted+="${package}_${version}_${arch}.deb"$'\n'; done
have_all() { [ -z "$(comm -23 <(printf '%s' "$wanted" | sort) <(printf '%s\n' "$1" | awk 'NF { print $1 }' | sort))" ]; }
assets="$(uploaded)"
if [ "$CI_PIPELINE_EVENT" = tag ]; then
  wait_minutes=${DEB_WAIT_MINUTES:-40}
  [[ $wait_minutes =~ ^[0-9]+$ ]] && [ "$wait_minutes" -le 45 ] \
    || { echo "FATAL: DEB_WAIT_MINUTES=$wait_minutes: at most 45, the tap token minted before the wait lasts 1 h" >&2; exit 1; }
  deadline=$((SECONDS + 60 * wait_minutes))
  until have_all "$assets"; do
    [ "$SECONDS" -lt "$deadline" ] || { echo "FATAL: $release of $repo still lacks the debs after $wait_minutes min: fork-release.yml's linux job did not attach them; once it has, re-run this as a manual run with TAG=$tag" >&2; exit 1; }
    echo "waiting for fork-release.yml to attach the debs to $release"
    sleep 60
    assets="$(uploaded)"
  done
fi
have_all "$assets" || { echo "FATAL: $release of $repo lacks ${package}_${version}_*.deb: run fork-release.yml with TAG=$tag DRY_RUN=false first" >&2; exit 1; }
debs="$work/debs"
mkdir -p "$debs"
for arch in $arches; do
  name="${package}_${version}_${arch}.deb"
  gh release download "$release" --repo "$repo" --dir "$debs" --pattern "$name"
  digest="$(printf '%s\n' "$assets" | awk -v n="$name" '$1 == n { print $2; exit }')"
  [ "$(sha256sum "$debs/$name" | awk '{ print $1 }')" = "$digest" ] \
    || { echo "FATAL: $name downloaded from $release does not match the release's sha256 $digest" >&2; exit 1; }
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
# The broker signs; the private key never reaches this step. A dry run signs too, so it proves the grant.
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
