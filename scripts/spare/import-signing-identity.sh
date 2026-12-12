#!/usr/bin/env bash
# Imports the fork's codesigning identity (team G8B3Z5UKYV, see sign-darwin.ts) into a throwaway keychain, made the user's
# default keychain and search list, so build-release.ts (sign-darwin.ts, which picks the identity through the search list)
# can sign the darwin binaries in a fresh macOS VM of the release pipeline. Fails unless a scratch binary signed the way
# sign-darwin.ts signs verifies with that team: a green step means the build can sign. Never run it on a Mac that already
# holds the identity in its login keychain.
#
# Environment (Woodpecker secrets, never printed):
#   MACOS_SIGNING_P12           base64 of the .p12 holding the "Apple Development: Loup Peluso (J7X92RUMDZ)" certificate
#                               and its private key
#   MACOS_SIGNING_P12_PASSWORD  the password protecting that .p12
set -euo pipefail

: "${MACOS_SIGNING_P12:?the macos_signing_p12 secret is empty: base64 of the fork signing identity .p12 (FORK.md, Signing)}"
: "${MACOS_SIGNING_P12_PASSWORD:?the macos_signing_p12_password secret is empty}"

team=G8B3Z5UKYV
work="$(mktemp -d)"
# macOS /bin/bash is 3.2: when `set -u` aborts the script while an EXIT trap is set, it exits with the trap's status and
# `$?` inside the trap reads 0, so only reaching the last line counts as success.
trap 'rm -rf "$work"; [ "${completed:-}" = 1 ] || exit 1' EXIT
keychain="$HOME/spare-signing.keychain-db"
keychain_password="$(uuidgen)"

# The identity only validates with Apple's WWDR G3 intermediate, which a fresh macOS without Xcode lacks.
wwdr_sha256=dcf21878c77f4198e4b4614f03d696d89c66c66008d4244e1b99161aac91601f
curl -fsSLo "$work/wwdr.cer" https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer
echo "$wwdr_sha256  $work/wwdr.cer" | shasum -a 256 -c - >/dev/null

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$work/wwdr.cer" -k "$keychain" >/dev/null
(umask 077 && printf '%s' "$MACOS_SIGNING_P12" | base64 --decode >"$work/identity.p12")
# Prints what the .p12 held ("1 identity imported" with its key, "1 certificate imported" without one); no secret.
security import "$work/identity.p12" -k "$keychain" -P "$MACOS_SIGNING_P12_PASSWORD" -T /usr/bin/codesign
# Lets codesign use the key without a GUI prompt nobody can answer in the VM.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null

# Prints a command, its output and its exit status, and never fails the script: the diagnosis records what the VM does
# without stopping at the first refusal.
show() {
	local status=0
	echo "\$ $*"
	"$@" 2>&1 || status=$?
	echo "(exit $status)"
}

# The user search list and default keychain live in $HOME/Library/Preferences/com.apple.security.plist. The local
# backend's fresh HOME has no Library, and without it `list-keychains -d user -s` silently changes nothing (pipeline #70:
# the list stayed empty until the directories existed), so codesign and `find-identity` never saw this keychain.
echo "user $(id -un), HOME=$HOME"
mkdir -p "$HOME/Library/Preferences" "$HOME/Library/Keychains"
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	existing+=("${line//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
security default-keychain -d user -s "$keychain"
search_list="$(security list-keychains -d user)"
echo "user search list:"
echo "$search_list"
case "$search_list" in
*"$keychain"*) ;;
*)
	echo "FATAL: the user search list does not hold $keychain after list-keychains -d user -s: codesign would not find the identity" >&2
	exit 1
	;;
esac

valid="$(security find-identity -v -p codesigning "$keychain")"
echo "--- valid codesigning identities:"
echo "$valid"
identity="$(sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) .*/\1/p' <<<"$valid" | head -n 1)"
if [ -z "$identity" ]; then
	echo "--- codesigning identities in the keychain, valid or not, with the reason an invalid one is refused:"
	security find-identity -p codesigning "$keychain" || true
	echo "--- keychain items by class (0x80001000 certificate, 0x00000010 private key, 0x0000000F public key):"
	security dump-keychain "$keychain" | awk '/^class:/ { print $2 }' | sort | uniq -c || true
	echo "FATAL: no valid codesigning identity in $keychain after importing macos_signing_p12: build-release.ts could not sign." >&2
	echo "No private key means the .p12 holds the certificate alone (re-export the identity with its key);" >&2
	echo "CSSMERR_TP_NOT_TRUSTED names a missing intermediate; CSSMERR_TP_CERT_EXPIRED or REVOKED a certificate to renew." >&2
	exit 1
fi
echo "--- the same identity under the basic X.509 policy (pipeline #70: CSSMERR_TP_NOT_TRUSTED while codesigning was valid):"
show security find-identity -v -p basic "$keychain"

# The gate: signs a fresh copy of /usr/bin/true as sign-darwin.ts signs (through the search list, hardened runtime,
# secure timestamp) and fails unless it verifies with the fork's team; an unsigned copy still carries /usr/bin/true's
# Apple signature, so it is verified only when codesign signed it. Pipeline #70's probes failed here with "unable to build
# chain to self-signed root" then errSecInternalComponent; codesign says no more, so the security subsystem's log of the
# attempt is printed with it (it names the refusal: MissingIntermediate, NOT_TRUSTED, or a key access denial).
probe="$work/omp-signing-probe"
cp /usr/bin/true "$probe"
since="$(date '+%Y-%m-%d %H:%M:%S')"
status=0
echo "--- probe signature:"
echo "\$ codesign --force --sign $identity --identifier omp-signing-probe --options runtime --timestamp $probe"
codesign --force --sign "$identity" --identifier omp-signing-probe --options runtime --timestamp "$probe" 2>&1 || status=$?
echo "(exit $status)"
sleep 2
echo "--- security log since $since (codesign, trustd, securityd; last 60 lines):"
/usr/bin/log show --start "$since" --info --debug --style compact \
	--predicate 'process == "codesign" OR process == "trustd" OR process == "securityd" OR subsystem == "com.apple.securityd"' 2>&1 \
	| grep -v '^Timestamp' | tail -n 60 || true
if [ "$status" -ne 0 ]; then
	echo "--- the private key's access control (application list and partition IDs; no key material):"
	security dump-keychain -a "$keychain" 2>&1 | tail -n 80 || true
	echo "FATAL: codesign refused to sign with $identity (see its output and the security log above): the build could not sign." >&2
	exit 1
fi
codesign --verify --strict "$probe" || { echo "FATAL: the probe was signed but does not verify" >&2; exit 1; }
details="$(codesign -dvv "$probe" 2>&1)"
grep -E '^(Authority|TeamIdentifier|Timestamp)=' <<<"$details" || true
grep -qx "TeamIdentifier=$team" <<<"$details" || { echo "FATAL: the probe was signed, but not by team $team" >&2; exit 1; }
echo "signing works: the probe is signed by team $team"
completed=1
