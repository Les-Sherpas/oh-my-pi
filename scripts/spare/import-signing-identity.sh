#!/usr/bin/env bash
# Imports the fork's codesigning identity (team G8B3Z5UKYV, see sign-darwin.ts) into a throwaway keychain so
# build-release.ts can sign the darwin binaries in a fresh macOS VM of the release pipeline. Never run it on a Mac that
# already holds the identity in its login keychain. Writes $HOME/spare-signing.env (SPARE_CODESIGN_IDENTITY, the SHA-1 to
# sign with, and SPARE_CODESIGN_KEYCHAIN), which the build step sources for sign-darwin.ts.
#
# Environment (Woodpecker secrets, never printed):
#   MACOS_SIGNING_P12           base64 of the .p12 holding the "Apple Development: Loup Peluso (J7X92RUMDZ)" certificate
#                               and its private key
#   MACOS_SIGNING_P12_PASSWORD  the password protecting that .p12
set -euo pipefail

: "${MACOS_SIGNING_P12:?the macos_signing_p12 secret is empty: base64 of the fork signing identity .p12 (FORK.md, Signing)}"
: "${MACOS_SIGNING_P12_PASSWORD:?the macos_signing_p12_password secret is empty}"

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
# Prints a command, its output and its exit status, and never fails the script: the diagnosis below records what the
# VM does without stopping at the first refusal.
show() {
	local status=0
	echo "\$ $*"
	"$@" 2>&1 || status=$?
	echo "(exit $status)"
}

echo "--- user and home directories:"
echo "user $(id -un), HOME=$HOME"
show dscl . -read "/Users/$(id -un)" NFSHomeDirectory
show ls -ld "$HOME/Library" "$HOME/Library/Preferences" "$HOME/Library/Keychains"
echo "--- keychain lists before the edit:"
show security list-keychains -d user
show security default-keychain -d user
show security list-keychains -d common
show security list-keychains -d system
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	existing+=("${line//\"/}")
done < <(security list-keychains -d user)
# user_search_list_shows LABEL: reports whether the user search list holds the keychain after the edit named LABEL.
user_search_list_shows() {
	local search_list
	echo "--- after $1:"
	show security list-keychains -d user
	show security default-keychain -d user
	search_list="$(security list-keychains -d user || true)"
	case "$search_list" in
	*"$keychain"*) echo "the user search list contains $keychain" ;;
	*) echo "WARNING: the user search list does not contain $keychain" ;;
	esac
}
# Control: the edit as pipeline #61 ran it, HOME without Library/Preferences.
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
user_search_list_shows "list-keychains -d user -s, HOME as given"
# H2: the user-domain keychain preferences are written under $HOME/Library/Preferences, which the local backend's fresh
# HOME lacks, so the edit above is a no-op. The one change: create those directories, then the same edit.
mkdir -p "$HOME/Library/Preferences" "$HOME/Library/Keychains"
show security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
show security default-keychain -d user -s "$keychain"
user_search_list_shows "mkdir \$HOME/Library/{Preferences,Keychains}, then the same edit and default-keychain -s"
show ls -la "$HOME/Library/Preferences"
real_home="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk '{ print $2 }' || true)"
if [ -n "$real_home" ] && [ "$real_home" != "$HOME" ]; then
	show ls -la "$real_home/Library/Preferences/com.apple.security.plist"
fi

# Which lookup makes `find-identity -v` count the identity valid: the keychain argument, the search list, or the search
# list once the keychain is also the default and freshly unlocked.
echo "--- find-identity -v with the keychain argument, then through the search list:"
show security find-identity -v -p codesigning "$keychain"
show security find-identity -v -p codesigning
show security find-identity -v -p basic "$keychain"
show security find-identity -v -p basic
security default-keychain -d user -s "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
echo "--- after default-keychain -d user -s and unlock-keychain:"
show security default-keychain -d user
show security list-keychains -d user
show security find-identity -v -p codesigning "$keychain"
show security find-identity -v -p codesigning
echo "--- the WWDR intermediate as the search list sees it:"
wwdr_seen="$(security find-certificate -a -Z -c "Apple Worldwide Developer Relations Certification Authority" 2>&1 || true)"
grep -E '^(SHA-1 hash|keychain):' <<<"$wwdr_seen" || echo "(not found through the search list)"
echo "--- trust settings (user, admin; system summarized):"
show security dump-trust-settings
show security dump-trust-settings -d
system_trust="$(security dump-trust-settings -s 2>&1 || true)"
echo "system trust settings: $(grep -c '^Cert ' <<<"$system_trust") certificates, $(grep -c 'Apple Root CA$' <<<"$system_trust") named Apple Root CA"

# Diagnosis for a codesigning identity that does not validate; prints certificates and item classes, never key material.
echo "--- codesigning identities in the keychain, valid or not, with the reason an invalid one is refused:"
security find-identity -p codesigning "$keychain" || true
echo "--- keychain items by class (0x80001000 certificate, 0x00000010 private key, 0x0000000F public key):"
security dump-keychain "$keychain" | awk '/^class:/ { print $2 }' | sort | uniq -c || true
echo "--- certificates in the keychain:"
security find-certificate -a -p "$keychain" >"$work/certificates.pem"
awk -v dir="$work" '/-----BEGIN CERTIFICATE-----/ { n++ } n { print > (dir "/certificate-" n ".pem") }' "$work/certificates.pem"
for certificate in "$work"/certificate-*.pem; do
	openssl x509 -in "$certificate" -noout -subject -issuer -dates -fingerprint -sha256 || true
	issuer="$(openssl x509 -in "$certificate" -noout -issuer || true)"
	case "$issuer" in
	*"Developer Relations"*)
		echo "trust evaluation, codeSign policy, intermediates from this keychain (-k) and from the search list (no -k):"
		show security verify-cert -c "$certificate" -p codeSign -k "$keychain"
		show security verify-cert -c "$certificate" -p codeSign
		;;
	esac
	echo
done

# Evidence only: signs scratch binaries with the identity listed without -v, through the search list (how sign-darwin.ts
# signs) and with --keychain (no search list), and checks each signature only when codesign made it: a copy codesign did
# not sign still carries /usr/bin/true's Apple signature. Reported, deciding nothing; the -v gate below decides the step.
probe_identity="$(security find-identity -p codesigning "$keychain" | sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) .*/\1/p' | head -n 1 || true)"
# probe_sign NAME [CODESIGN_ARGS...]: signs a fresh copy of /usr/bin/true as NAME, then verifies it if that worked.
probe_sign() {
	local name="$1" status=0
	shift
	cp /usr/bin/true "$work/$name"
	echo "\$ codesign --force --sign $probe_identity $* --identifier omp-signing-probe --options runtime --timestamp $work/$name"
	codesign --force --sign "$probe_identity" "$@" --identifier omp-signing-probe --options runtime --timestamp "$work/$name" 2>&1 || status=$?
	echo "(exit $status)"
	if [ "$status" -eq 0 ]; then
		show codesign --verify --strict --verbose=4 "$work/$name"
		show codesign -dvvv "$work/$name"
	else
		echo "probe $name not signed: nothing to verify"
	fi
}
if [ -n "$probe_identity" ]; then
	echo "--- probe signature through the search list:"
	probe_sign probe-search-list
	echo "--- probe signature with --keychain $keychain:"
	probe_sign probe-keychain --keychain "$keychain"
else
	echo "--- probe signatures skipped: find-identity without -v lists no identity"
fi

valid="$(security find-identity -v -p codesigning "$keychain")"
echo "--- valid codesigning identities:"
echo "$valid"
if ! grep -Eq '^ *[0-9]+\) [0-9A-F]{40} ' <<<"$valid"; then
	echo "FATAL: no valid codesigning identity in $keychain after importing macos_signing_p12: build-release.ts could not sign." >&2
	echo "See the diagnosis above: no private key means the .p12 holds the certificate alone (re-export the identity with its key);" >&2
	echo "CSSMERR_TP_NOT_TRUSTED names a missing intermediate; CSSMERR_TP_CERT_EXPIRED or REVOKED a certificate to renew." >&2
	exit 1
fi
completed=1
