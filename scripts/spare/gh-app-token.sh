#!/usr/bin/env bash
# `gh-app-token.sh <owner/repo>...`: prints a 1 h installation token of the GitHub App les-sherpas-woodpecker-ci,
# limited to the named repositories (one owner). GH_APP_ID and GH_APP_PEM (the private key's PEM text) come from the
# Woodpecker secrets gh_app_id and gh_app_pem. Needs bash, openssl (LibreSSL on the Mac VMs), curl, grep and sed: no jq,
# so it runs as is in the Debian images of the Linux pipelines and in the macOS pool. Mint right before use: a step that
# outlives the hour mints again.
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: gh-app-token.sh <owner/repo>..." >&2; exit 2; }
: "${GH_APP_ID:?the gh_app_id secret is empty}"
: "${GH_APP_PEM:?the gh_app_pem secret is empty}"
owner=${1%%/*}
names=
for repo in "$@"; do
  [ "${repo%%/*}" = "$owner" ] || { echo "FATAL: $repo is not under $owner: one token covers one owner" >&2; exit 2; }
  names="$names${names:+,}\"${repo#*/}\""
done

pem=$(mktemp)
trap 'rm -f "$pem"' EXIT
chmod 600 "$pem"
printf '%s\n' "$GH_APP_PEM" > "$pem"

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
claims=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now - 60)) $((now + 540)) "$GH_APP_ID" | b64url)
signature=$(printf '%s.%s' "$header" "$claims" | openssl dgst -sha256 -sign "$pem" | b64url)
jwt="$header.$claims.$signature"

api() { curl -fsS -H "Authorization: Bearer $jwt" -H 'Accept: application/vnd.github+json' "$@"; }
# The installation object's own id is its first key; the nested account's id comes later.
installation=$(api "https://api.github.com/repos/$1/installation" | grep -o '"id": *[0-9]*' | head -1 | grep -o '[0-9]*$')
[ -n "$installation" ] || { echo "FATAL: les-sherpas-woodpecker-ci is not installed on $1" >&2; exit 1; }
token=$(api -X POST -d "{\"repositories\":[$names]}" "https://api.github.com/app/installations/$installation/access_tokens" \
  | grep -o '"token": *"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
[ -n "$token" ] || { echo "FATAL: no installation token for $*" >&2; exit 1; }
printf '%s\n' "$token"
