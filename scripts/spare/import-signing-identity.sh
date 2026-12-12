#!/usr/bin/env bash
# Imports the fork's Developer ID Application identity into a throwaway keychain, made the user's default keychain and
# search list, so build-release.ts (sign-darwin.ts, which picks the identity through the search list) can sign the darwin
# binaries on a fresh macOS runner of the release workflow. The identity is the one the .p12 holds; nothing names it here.
# Fails unless that identity is a Developer ID Application certificate of team APPLE_TEAM_ID, trustd builds its chain under
# codesign's conditions, and a scratch binary signed with it (hardened runtime, secure timestamp) verifies with that team
# and authority: a green step means the build can sign. Never run it on a Mac that already holds the identity in its login
# keychain.
#
# Environment (secrets of the `release` environment, never printed):
#   MACOS_SIGNING_P12           base64 of the .p12 holding the "Developer ID Application: <team name> (<team id>)"
#                               certificate and its private key
#   MACOS_SIGNING_P12_PASSWORD  the password protecting that .p12
#   APPLE_TEAM_ID               the team the certificate must belong to, the one notarization submits as
set -euo pipefail

: "${MACOS_SIGNING_P12:?the MACOS_SIGNING_P12 secret is empty: base64 of the fork Developer ID Application .p12 (FORK.md, Signing)}"
: "${MACOS_SIGNING_P12_PASSWORD:?the MACOS_SIGNING_P12_PASSWORD secret is empty}"
: "${APPLE_TEAM_ID:?the APPLE_TEAM_ID secret is empty: the Apple team the binaries are signed and notarized by}"

team="$APPLE_TEAM_ID"
work="$(mktemp -d)"
# macOS /bin/bash is 3.2: when `set -u` aborts the script while an EXIT trap is set, it exits with the trap's status and
# `$?` inside the trap reads 0, so only reaching the last line counts as success.
trap 'rm -rf "$work"; [ "${completed:-}" = 1 ] || exit 1' EXIT
keychain="$HOME/spare-signing.keychain-db"
keychain_password="$(uuidgen)"

# A Developer ID certificate only validates with Apple's Developer ID G2 intermediate, which a fresh macOS without Xcode
# may lack. Pinned by SHA-256 (the digest sherpas-flock's macos-keychain.sh pins).
intermediate_sha256=f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a
curl -fsSL --retry 3 -o "$work/DeveloperIDG2CA.cer" https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer
echo "$intermediate_sha256  $work/DeveloperIDG2CA.cer" | shasum -a 256 -c - >/dev/null

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
(umask 077 && printf '%s' "$MACOS_SIGNING_P12" | base64 --decode >"$work/identity.p12")
# Prints what the .p12 held ("1 identity imported" with its key, "1 certificate imported" without one); no secret.
security import "$work/identity.p12" -f pkcs12 -k "$keychain" -P "$MACOS_SIGNING_P12_PASSWORD" -T /usr/bin/codesign
# The .p12 may already carry the intermediate, and the import then refuses a duplicate.
if ! out="$(security import "$work/DeveloperIDG2CA.cer" -f x509 -k "$keychain" 2>&1)"; then
	case "$out" in *"already exists"*) ;; *) echo "$out" >&2; exit 1 ;; esac
fi
# Lets codesign use the key without a GUI prompt nobody can answer on a runner.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null

# The user search list and default keychain live in $HOME/Library/Preferences/com.apple.security.plist; without that
# directory `list-keychains -d user -s` silently changes nothing, and codesign and `find-identity` never see this keychain.
mkdir -p "$HOME/Library/Preferences" "$HOME/Library/Keychains"
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	existing+=("${line//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
security default-keychain -d user -s "$keychain"
case "$(security list-keychains -d user)" in
*"$keychain"*) ;;
*)
	echo "FATAL: the user search list does not hold $keychain after list-keychains -d user -s: codesign would not find the identity" >&2
	exit 1
	;;
esac

valid="$(security find-identity -v -p codesigning "$keychain")"
echo "--- valid codesigning identities:"
echo "$valid"
# `  1) <SHA-1> "Developer ID Application: Les Sherpas (2A799699M5)"`: Apple ends the name with the Team ID in parentheses.
matches="$(sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) "(Developer ID Application: .*)"$/\1 \2/p' <<<"$valid")"
if [ "$(grep -c . <<<"$matches")" != 1 ]; then
	echo "--- codesigning identities in the keychain, valid or not, with the reason an invalid one is refused:"
	security find-identity -p codesigning "$keychain" || true
	echo "--- keychain items by class (0x80001000 certificate, 0x00000010 private key, 0x0000000F public key):"
	security dump-keychain "$keychain" | awk '/^class:/ { print $2 }' | sort | uniq -c || true
	echo "FATAL: MACOS_SIGNING_P12 must hold exactly one valid Developer ID Application identity; found the above." >&2
	echo "An Apple Development or Developer ID Installer certificate cannot sign a notarized CLI; no private key means the" >&2
	echo ".p12 holds the certificate alone (re-export it with its key); CSSMERR_TP_NOT_TRUSTED names a missing intermediate;" >&2
	echo "CSSMERR_TP_CERT_EXPIRED or REVOKED a certificate to renew." >&2
	exit 1
fi
sha="${matches%% *}"
name="${matches#* }"
cert_team="$(sed -nE 's/.*\(([A-Z0-9]{10})\)$/\1/p' <<<"$name")"
[ "$cert_team" = "$team" ] || {
	echo "FATAL: \"$name\" belongs to team '$cert_team', not APPLE_TEAM_ID: notarization submits as APPLE_TEAM_ID and the binaries must be signed by it" >&2
	exit 1
}
echo "identity: $sha \"$name\""

# codesign builds the signature's certificate chain in trustd under the basic X.509 policy: from the leaf alone, no
# network, through the search list, the System keychain and the system roots. `verify-cert -p basic` on the leaf
# reproduces that; a chain that stops at the leaf makes codesign fail with errSecInternalComponent.
leaf="$work/leaf.pem"
security find-certificate -c "$name" -p "$keychain" >"$leaf" || { echo "FATAL: \"$name\" not found in $keychain" >&2; exit 1; }
[ "$(openssl x509 -in "$leaf" -noout -fingerprint -sha1 | tr -d : | sed 's/.*=//')" = "$sha" ] \
	|| { echo "FATAL: the certificate named \"$name\" is not the identity $sha" >&2; exit 1; }
openssl x509 -in "$leaf" -noout -subject -issuer -enddate
echo "--- chain as codesign builds it (basic policy: leaf only, no network)"
security verify-cert -p basic -v -c "$leaf" || {
	echo "FATAL: trustd cannot build a chain from the signing certificate to a trusted root under the basic policy (what codesign uses, no network); see the verify-cert -v chain above" >&2
	exit 1
}

# macOS has no timeout(1): runs a command, killed after 60 s so a hung keychain dialog cannot block the step; returns its
# status (143 when killed). The watchdog's output goes to /dev/null so its orphaned sleep holds no pipe of the step.
run_limited() {
	"$@" &
	local pid=$!
	(
		sleep 60
		kill "$pid" 2>/dev/null
	) >/dev/null 2>&1 &
	local w=$!
	wait "$pid"
	local rc=$?
	kill "$w" 2>/dev/null || true
	return "$rc"
}

# The probe signs a fresh copy of /usr/bin/true exactly as sign-darwin.ts signs the build (a later step of this workflow,
# same HOME): the identity looked up through the user search list (no --keychain), an omp-* identifier, hardened runtime,
# secure timestamp and omp's entitlements. An unsigned copy still carries /usr/bin/true's Apple signature, so the probe is
# inspected only after codesign signed it.
entitlements="$(cd "$(dirname "$0")/.." && pwd)/macos-entitlements.plist"
probe="$work/probe"
cp /usr/bin/true "$probe"
echo "--- probe: as sign-darwin.ts signs: search list, hardened runtime, secure timestamp (timestamp.apple.com), entitlements"
run_limited codesign --force --sign "$sha" --identifier omp-signing-probe --options runtime --timestamp --entitlements "$entitlements" "$probe" || {
	echo "(exit $?)"
	echo "--- the private key's access control (application list and partition IDs; no key material):"
	security dump-keychain -a "$keychain" 2>&1 | tail -n 80 || true
	echo "FATAL: codesign refused to sign. \"no identity found\" means the user search list does not reach $keychain; a timestamp error means timestamp.apple.com is unreachable; exit 143 means a keychain dialog hung it" >&2
	exit 1
}
codesign --verify --strict "$probe" || { echo "FATAL: the probe was signed but does not verify" >&2; exit 1; }
details="$(codesign -dvvv "$probe" 2>&1)"
grep -E '^(Authority|TeamIdentifier|Timestamp|CodeDirectory)' <<<"$details" || true
grep -qx "TeamIdentifier=$team" <<<"$details" || { echo "FATAL: the probe was signed, but not by team APPLE_TEAM_ID" >&2; exit 1; }
grep -qx "Authority=$name" <<<"$details" || { echo "FATAL: the probe's leaf authority is not \"$name\"" >&2; exit 1; }
echo "signing works: the probe is signed by \"$name\" (team APPLE_TEAM_ID), hardened runtime, secure timestamp"
completed=1
