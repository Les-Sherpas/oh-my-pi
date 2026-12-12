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
security import "$work/identity.p12" -k "$keychain" -P "$MACOS_SIGNING_P12_PASSWORD" -T /usr/bin/codesign >/dev/null
# Lets codesign use the key without a GUI prompt nobody can answer in the VM.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	existing+=("${line//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
security find-identity -v -p codesigning "$keychain"
completed=1
