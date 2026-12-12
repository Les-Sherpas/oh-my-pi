#!/usr/bin/env bash
# Imports the fork's codesigning identity (team G8B3Z5UKYV, see sign-darwin.ts) into a throwaway keychain, made the user's
# default keychain and search list, so build-release.ts (sign-darwin.ts, which picks the identity through the search list)
# can sign the darwin binaries on a fresh macOS runner of the release workflow. Fails unless trustd builds the leaf's chain under
# codesign's conditions and a scratch binary signed with that identity (hardened runtime, secure timestamp) verifies with
# that team: a green step means the build can sign. Never run it on a Mac that already
# holds the identity in its login keychain.
#
# Environment (secrets of the `release` environment, never printed):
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

# codesign builds the signature's certificate chain in trustd under the basic X.509 policy: from the leaf alone, no
# network, through trustd's own search list (read from its own HOME, never this step's), the System keychain and the
# system roots. `verify-cert -p basic` on the leaf reproduces exactly that (its -k and -L are no-ops). Pipeline #74: the VM's
# System keychain holds the expired WWDR G1, not G3, so the chain stopped at the leaf; codesign then prints "unable to
# build chain to self-signed root" and fails with errSecInternalComponent. The fix is G3 in the golden image's
# /Library/Keychains/System.keychain (sherpas-infrastructure); nothing in this keychain can reach that trustd.
sha=93036012BC97AC63690AA6174829BDE09DFA1779
leaf="$work/leaf.pem"
security find-certificate -c "Apple Development: Loup Peluso (J7X92RUMDZ)" -p "$keychain" >"$leaf" \
	|| { echo "FATAL: signing certificate not found in $keychain" >&2; exit 1; }
[ "$(openssl x509 -in "$leaf" -noout -fingerprint -sha1 | tr -d : | sed 's/.*=//')" = "$sha" ] \
	|| { echo "FATAL: the certificate found is not $sha" >&2; exit 1; }
# macOS's LibreSSL has no `x509 -ext`: the CA Issuers URL is read off the -text output.
openssl x509 -in "$leaf" -noout -text | grep -A1 'Authority Information Access' || true
echo "--- launchd context of this step (Aqua/Background: the trustd agent of manageruid; System/LoginWindow: the system trustd)"
echo "uid=$(id -u) managername=$(launchctl managername 2>&1) manageruid=$(launchctl manageruid 2>&1)"
# shellcheck disable=SC2009 # pgrep prints no uid or user, which tell which trustd answers
ps -axo uid=,user=,pid=,command= | grep '[t]rustd' || true
echo "--- chain as codesign builds it (basic policy: leaf only, no network)"
chain_ok=1
security verify-cert -p basic -v -c "$leaf" || chain_ok=0
echo "--- code-signing policy (may download the intermediate)"
security verify-cert -p codeSign -v -c "$leaf" || true

# macOS 26 has no timeout(1): runs a command, killed after 60 s so a hung keychain dialog cannot block the step; returns
# its status (143 when killed). The watchdog's output goes to /dev/null so its orphaned sleep holds no pipe of the step.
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
# Prints what tells a key refusal from a locked keychain, without key material.
key_access() {
	echo "--- keychain settings (fails when the keychain is locked):"
	show security show-keychain-info "$keychain"
	echo "--- the private key's access control (application list and partition IDs; no key material):"
	security dump-keychain -a "$keychain" 2>&1 | tail -n 80 || true
}

[ "$chain_ok" = 1 ] || {
	echo "FATAL: trustd cannot build a chain from the signing certificate to a trusted root under the basic policy (what codesign uses, no network); see the verify-cert -v chain above. If it stops at the leaf, the VM lacks WWDR G3 in /Library/Keychains/System.keychain" >&2
	exit 1
}

# Two probes on a fresh copy of /usr/bin/true. The first, pinned to this keychain, needs the chain and the private key, no
# network. The second signs exactly as sign-darwin.ts signs the build (a later step of this workflow, same HOME): the
# identity looked up through the user search list (no --keychain), an omp-* identifier, hardened runtime, secure timestamp
# and omp's entitlements. An unsigned copy still carries /usr/bin/true's Apple signature, so the probe is inspected only
# after codesign signed it.
entitlements="$(cd "$(dirname "$0")/.." && pwd)/macos-entitlements.plist"
probe="$work/probe"
cp /usr/bin/true "$probe"
echo "--- probe 1: chain + private key, --timestamp=none"
run_limited codesign --force --sign "$sha" --keychain "$keychain" --timestamp=none "$probe" || {
	echo "(exit $?)"
	key_access
	echo "FATAL: codesign refused to sign with $sha without a timestamp. With the chain warning above, trustd still built no chain; without it, the key lookup or the key use failed (locked keychain, ACL or partition refusal); exit 143 means a dialog hung it" >&2
	exit 1
}
echo "--- probe 2: as sign-darwin.ts signs: search list, hardened runtime, secure timestamp (timestamp.apple.com), entitlements"
run_limited codesign --force --sign "$sha" --identifier omp-signing-probe --options runtime --timestamp --entitlements "$entitlements" "$probe" || {
	echo "(exit $?)"
	echo "FATAL: codesign signed with the keychain named but not as the build signs. \"no identity found\" means the user search list does not reach $keychain (the build would not find it either); a timestamp error means timestamp.apple.com is unreachable from the VM; exit 143 means it hung" >&2
	exit 1
}
codesign --verify --strict "$probe" || { echo "FATAL: the probe was signed but does not verify" >&2; exit 1; }
details="$(codesign -dvvv "$probe" 2>&1)"
grep -E '^(Authority|TeamIdentifier|Timestamp)=' <<<"$details" || true
grep -qx "TeamIdentifier=$team" <<<"$details" || { echo "FATAL: the probe was signed, but not by team $team" >&2; exit 1; }
echo "signing works: the probe is signed by team $team"
completed=1
