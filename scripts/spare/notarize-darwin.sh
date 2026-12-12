#!/usr/bin/env bash
# Notarizes the signed darwin binaries of a built fork release (dist/spare/<version>/ from build-release.ts) and checks that
# Gatekeeper accepts each as "Notarized Developer ID". Notarizing changes no file and publishes nothing (Apple records a
# ticket for each binary's code directory hash), so a dry run notarizes too. A bare Mach-O cannot carry a stapled ticket
# (`stapler` staples only bundles, disk images and installer packages): Gatekeeper looks the ticket up online when a
# quarantined binary first runs, so SHA256SUMS stays valid after this step.
#
# Usage: APPLE_ID=… APPLE_APP_PASSWORD=… APPLE_TEAM_ID=… bash scripts/spare/notarize-darwin.sh dist/spare/<version>
# Environment (secrets of the `release` environment, never printed):
#   APPLE_ID            the Apple Account that submits, a member of the team
#   APPLE_APP_PASSWORD  an app-specific password of that account
#   APPLE_TEAM_ID       the team the binaries are signed by and submitted as
set -euo pipefail

dir="${1:?usage: notarize-darwin.sh <dist/spare/<version> directory>}"
: "${APPLE_ID:?the APPLE_ID secret is empty: the Apple Account notarization submits with}"
: "${APPLE_APP_PASSWORD:?the APPLE_APP_PASSWORD secret is empty: an app-specific password of APPLE_ID}"
: "${APPLE_TEAM_ID:?the APPLE_TEAM_ID secret is empty: the team the binaries are signed by}"

binaries=()
for file in "$dir"/omp-darwin-*; do
	[ -f "$file" ] && binaries+=("$file")
done
[ "${#binaries[@]}" -gt 0 ] || { echo "FATAL: no omp-darwin-* binary in $dir: build the darwin targets first" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/omp"
cp "${binaries[@]}" "$work/omp/"
ditto -c -k --keepParent "$work/omp" "$work/omp-darwin.zip"

# The app-specific password never goes on a command line: notarytool reads it at its own password prompt, here from
# stdin (a CI step has no terminal), validates it with Apple and stores it as a profile in the throwaway signing keychain
# import-signing-identity.sh made, which the workflow deletes at the end. Every later call names only the profile.
keychain="$HOME/spare-signing.keychain-db"
[ -f "$keychain" ] || { echo "FATAL: $keychain not found: run import-signing-identity.sh first" >&2; exit 1; }
profile=spare-notary
printf '%s\n' "$APPLE_APP_PASSWORD" |
	xcrun notarytool store-credentials "$profile" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --keychain "$keychain" ||
	{ echo "FATAL: notarytool could not store and validate the notary credentials of APPLE_ID for APPLE_TEAM_ID" >&2; exit 1; }
auth=(--keychain-profile "$profile" --keychain "$keychain")
echo "--- submitting $(cd "$work/omp" && echo *) to Apple's notary service"
status=0
xcrun notarytool submit "$work/omp-darwin.zip" "${auth[@]}" --wait --timeout 45m --output-format json >"$work/result.json" || status=$?
cat "$work/result.json"
echo
id="$(plutil -extract id raw -o - "$work/result.json" 2>/dev/null || true)"
verdict="$(plutil -extract status raw -o - "$work/result.json" 2>/dev/null || true)"
# The log lists, per file, every issue the service found; on Accepted it is the record of what was notarized.
if [ -n "$id" ]; then
	echo "--- notary log of submission $id"
	xcrun notarytool log "$id" "${auth[@]}" || echo "(the log of $id could not be fetched)"
fi
[ "$verdict" = Accepted ] || {
	echo "FATAL: notarization ended '${verdict:-no status}' (notarytool exit $status), not Accepted: see the log above" >&2
	exit 1
}

# `--type install` assesses a file as Gatekeeper does on download; `--type execute` refuses any Mach-O that is not an app
# bundle. Accepted means Apple published the ticket, but Gatekeeper's online lookup may lag behind it for a short while.
spctl --status || true
for file in "${binaries[@]}"; do
	for attempt in 1 2 3 4 5 6; do
		assessment="$(spctl --assess --type install -vv "$file" 2>&1 || true)"
		grep -qx "source=Notarized Developer ID" <<<"$assessment" && break
		[ "$attempt" = 6 ] && {
			echo "$assessment"
			echo "FATAL: Gatekeeper does not assess $file as Notarized Developer ID" >&2
			exit 1
		}
		sleep 20
	done
	echo "$assessment"
done
echo "notarized: every darwin binary is accepted by Gatekeeper as Notarized Developer ID"
