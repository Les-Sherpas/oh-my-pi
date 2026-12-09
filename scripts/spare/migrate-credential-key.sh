#!/usr/bin/env bash
# One-time move of omp's credential master key from the stock build to the fork build (FORK.md, "Switching from stock").
#
# The master key lives in the login Keychain item sh.omp.agent / credential-key, readable without a prompt only by the
# team that created it: the stock omp (VTLHGQC72S) today, the fork (G8B3Z5UKYV, sign-darwin.ts) afterwards. The fork
# cannot read or overwrite the stock's item (macOS blocks on a password dialog), but anyone can delete it with
# `security`, and the fork can then create its own and re-seal agent.db under the key it is given.
#
#   bash migrate-credential-key.sh export   with the STOCK omp installed: saves its master key (0600) and backs up agent.db
#   bash migrate-credential-key.sh import   with the FORK omp installed: replaces the Keychain item with the saved key
#
# Between the two steps nothing may run the stock omp: it would create a new key and seal new logins under it.
# Environment overrides (tests): OMP_KEY_MIGRATION_FILE, OMP_AGENT_DB, FORK_TEAM_ID.
set -euo pipefail

phase="${1:-}"
keyfile="${OMP_KEY_MIGRATION_FILE:-$HOME/.omp/credential-key.migration}"
db="${OMP_AGENT_DB:-$HOME/.omp/agent/agent.db}"
fork_team="${FORK_TEAM_ID:-G8B3Z5UKYV}"

die() { echo "migrate-credential-key: $*" >&2; exit 1; }
valid_key() { [[ "$1" =~ ^[A-Za-z0-9+/]{43}=$ ]]; }

case "$phase" in
export)
	[ ! -e "$keyfile" ] || die "$keyfile already exists: a migration is in progress; run 'import', or delete that file to start over"
	key="$(omp auth key)" || die "'omp auth key' failed: this omp cannot read the credential master key"
	valid_key "$key" || die "'omp auth key' printed something that is not a master key (43 base64 characters and '=')"
	mkdir -p "$(dirname "$keyfile")"
	(umask 077 && printf '%s\n' "$key" >"$keyfile")
	sqlite3 "$db" ".backup '$db.pre-fork-migration'"
	echo "saved the master key to $keyfile and backed up $db to $db.pre-fork-migration"
	echo "next: switch to the fork build, then: bash $0 import"
	;;
import)
	[ -f "$keyfile" ] || die "$keyfile not found: run 'export' with the stock omp first"
	key="$(<"$keyfile")"
	valid_key "$key" || die "$keyfile does not hold a master key"
	[[ "$(omp --version)" == *-spare.* ]] || die "the omp on PATH is not a fork build ($(omp --version)); switch to the fork first"
	omp_path="$(readlink -f "$(command -v omp)")"
	team="$(codesign -dvv "$omp_path" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
	[ "$team" = "$fork_team" ] || die "$omp_path is signed by '${team:-no team}', not $fork_team: it could not keep the key in the Keychain"
	security delete-generic-password -s sh.omp.agent -a credential-key >/dev/null 2>&1 || true
	printf '%s\n' "$key" | omp auth key - >/dev/null
	[ "$(omp auth key)" = "$key" ] || die "the fork's Keychain item does not hold the saved key; $keyfile kept"
	rm -f "$keyfile"
	echo "the fork now holds the credential master key; removed $keyfile (backup kept at $db.pre-fork-migration)"
	;;
*)
	die "usage: migrate-credential-key.sh export|import"
	;;
esac
