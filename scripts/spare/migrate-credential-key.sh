#!/usr/bin/env bash
# One-time move of omp's credential master key to another signing team's build (FORK.md, "Switching from stock" and
# "Switching signing team").
#
# The master key lives in the login Keychain item sh.omp.agent / credential-key, readable without a prompt only by the
# team that created it: the stock omp (VTLHGQC72S), or the fork build that created it (sign-darwin.ts). A build of
# another team cannot read or overwrite that item (macOS blocks on a password dialog), but anyone can delete it with
# `security`, and the new build can then create its own and re-seal agent.db under the key it is given.
#
#   bash migrate-credential-key.sh export   with the build that holds the key installed (stock, or the fork of the
#                                           previous team): saves its master key (0600) and backs up agent.db
#   bash migrate-credential-key.sh import   with the new fork build installed: replaces the Keychain item with the saved key
#
# A fork build after 19.4.9-spare.5 imports the saved key by itself on its first start (migrateVaultKey in
# packages/ai/src/auth/credential-cipher.ts reads the same file), so `import` is only needed with an earlier fork build.
# Between the two steps nothing may run omp: the old build would create a new key and seal new logins under it, an
# earlier fork build would ask for the Keychain password.
# Environment overrides (tests): OMP_KEY_MIGRATION_FILE, OMP_AGENT_DB.
set -euo pipefail

phase="${1:-}"
keyfile="${OMP_KEY_MIGRATION_FILE:-$HOME/.omp/credential-key.migration}"
db="${OMP_AGENT_DB:-$HOME/.omp/agent/agent.db}"
stock_team=VTLHGQC72S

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
	echo "next: switch to the new fork build; a build after 19.4.9-spare.5 imports the key on its first start (check: omp auth key >/dev/null), an earlier one needs: bash $0 import"
	;;
import)
	[ -f "$keyfile" ] || die "$keyfile not found: run 'export' with the build that holds the key first"
	key="$(<"$keyfile")"
	valid_key "$key" || die "$keyfile does not hold a master key"
	[[ "$(omp --version)" == *-spare.* ]] || die "the omp on PATH is not a fork build ($(omp --version)); switch to the fork first"
	omp_path="$(readlink -f "$(command -v omp)")"
	team="$(codesign -dvv "$omp_path" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
	[ -n "$team" ] && [ "$team" != "not set" ] || die "$omp_path is signed by no team: it could not keep the key in the Keychain"
	[ "$team" != "$stock_team" ] || die "$omp_path is signed by the stock team $stock_team: install the fork build first"
	echo "the fork build on PATH is signed by team $team"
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
