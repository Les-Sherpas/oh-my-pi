#!/usr/bin/env bash
# Imports the fork's codesigning identity (team G8B3Z5UKYV, see sign-darwin.ts) into a throwaway keychain so
# build-release.ts can sign the darwin binaries in a fresh macOS VM of the release pipeline. Never run it on a Mac that
# already holds the identity in its login keychain.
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
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	existing+=("${line//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}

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
		echo "trust evaluation (codeSign policy, intermediates from this keychain):"
		security verify-cert -c "$certificate" -p codeSign -k "$keychain" 2>&1 || true
		;;
	esac
	echo
done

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
