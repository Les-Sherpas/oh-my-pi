#!/usr/bin/env bash
# Proves on a macOS runner (fork-key-migration.yml) that a build of one signing team takes over the credential master key
# a build of another team stored, with no Keychain dialog (FORK.md, "Switching signing team"). It needs no secret: the old
# team's build is the stock v19.4.9 release (VTLHGQC72S), the new one this tree run by setup-bun's signed bun, and the
# stock build stands where the formula puts the 19.4.9-spare.5 build, libexec/omp-previous-signing-team beside the
# running binary. Any dialog blocks the omp that raised it, which is then killed and fails the test.
#
# Replaces ~/.omp, the user's default keychain and ~/.bun/libexec: run it on a throwaway CI runner only.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] || {
	echo "FATAL: this test replaces ~/.omp and the default keychain: run it on a CI runner" >&2
	exit 1
}
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
keychain="$HOME/Library/Keychains/omp-key-migration.keychain-db"
trap 'security delete-keychain "$keychain" 2>/dev/null || true; rm -rf "$work"' EXIT

fail() {
	echo "FATAL: $*" >&2
	echo "--- the end of omp's log:" >&2
	tail -n 40 "$HOME"/.omp/logs/omp.*.log >&2 2>/dev/null || true
	exit 1
}

# macOS has no timeout(1): runs a command, killed after $1 s (status 143) so a Keychain dialog nobody answers fails the
# test instead of hanging it. The watchdog's output goes to /dev/null so its orphaned sleep holds no pipe of the step.
limited() {
	local seconds=$1
	shift
	"$@" &
	local pid=$!
	(
		sleep "$seconds"
		kill "$pid" 2>/dev/null
	) >/dev/null 2>&1 &
	local watchdog=$!
	local rc=0
	wait "$pid" || rc=$?
	kill "$watchdog" 2>/dev/null || true
	return "$rc"
}

team_of() { codesign -dvv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }

case "$(uname -m)" in
arm64) asset=omp-darwin-arm64 sha=ed141c10212420d54b5648db8aa6464c6e45784be8e773cace2f6db6299a2682 ;;
x86_64) asset=omp-darwin-x64 sha=52d2b2e6d6783ab2e68f829068b47ea60c428c17bd551c698ea3ae67924d5f82 ;;
*) fail "unsupported architecture $(uname -m)" ;;
esac
stock="$work/omp-stock"
curl -fsSL -o "$stock" "https://github.com/can1357/oh-my-pi/releases/download/v19.4.9/$asset"
echo "$sha  $stock" | shasum -a 256 -c
chmod 0755 "$stock"
bun_path="$(realpath "$(command -v bun)")"
old_team="$(team_of "$stock")"
new_team="$(team_of "$bun_path")"
echo "old build: stock omp $("$stock" --version), team $old_team"
echo "new build: this tree run by $bun_path (bun $(bun --version)), team ${new_team:-none}"
[ "$old_team" = VTLHGQC72S ] || fail "the stock build is signed by '$old_team', not VTLHGQC72S"
[ -n "$new_team" ] && [ "$new_team" != "not set" ] && [ "$new_team" != "$old_team" ] ||
	fail "bun is signed by team '$new_team': the test needs a team other than $old_team"

# A throwaway keychain, unlocked and never locking, made the default (where omp's vault entry lands) and first in the
# search list. vaultWritable() in credential-cipher.ts wants a login keychain file to exist before it creates a key.
security create-keychain -p test "$keychain"
security set-keychain-settings "$keychain"
security unlock-keychain -p test "$keychain"
mkdir -p "$HOME/Library/Preferences"
existing=()
while IFS= read -r line; do
	line="${line#"${line%%[![:space:]]*}"}"
	line="${line#\"}"
	existing+=("${line%\"}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" ${existing[@]+"${existing[@]}"}
security default-keychain -d user -s "$keychain"
[ -e "$HOME/Library/Keychains/login.keychain-db" ] || security create-keychain -p test login.keychain
rm -rf "$HOME/.omp"

new=(bun "$root/packages/coding-agent/src/cli.ts")
libexec="$(dirname "$bun_path")/../libexec"
reader="$libexec/omp-previous-signing-team"
rm -f "$reader"

echo "--- the old build stores a login, sealed under a key it creates in the vault"
secret="sk-key-migration-$(uuidgen)"
printf '{"version":1,"credentials":[{"provider":"spare-key-migration","credential":{"type":"api_key","key":"%s"}}]}\n' \
	"$secret" >"$work/login.json"
OMP_AUTH_ENCRYPT=true limited 120 "$stock" auth import "$work/login.json"
db="$HOME/.omp/agent/agent.db"
[ "$(sqlite3 "$db" "SELECT count(*) FROM auth_credentials WHERE salt IS NOT NULL")" -ge 1 ] ||
	fail "the stock build stored the login unsealed: the test would prove nothing"
[ "$(sqlite3 "$db" "SELECT count(*) FROM auth_credentials WHERE data LIKE '%$secret%'")" = 0 ] ||
	fail "the login is in agent.db in plaintext"
old_key="$(limited 60 "$stock" auth key 2>/dev/null)" || fail "the stock build cannot read the key it stored"

echo "--- control: without the previous team's omp, the new build cannot open the old team's entry"
rc=0
limited 45 "${new[@]}" auth export >"$work/control.json" 2>"$work/control.err" || rc=$?
! grep -q "$secret" "$work/control.json" ||
	fail "the new build read the old team's login with no takeover: this runner does not enforce the Keychain partition"
echo "the new build did not read the login (exit $rc; 143 means it was killed waiting on a dialog)"
[ ! -e "$HOME/.omp/credential-key.team" ] || fail "the control run wrote credential-key.team"

echo "--- takeover: the old team's omp beside the new build"
mkdir -p "$libexec"
cp "$stock" "$reader"
started=$SECONDS
limited 120 "${new[@]}" auth export >"$work/after.json" || fail "the new build failed or hung (a dialog) during the takeover"
grep -q "$secret" "$work/after.json" || fail "the new build does not read the old build's login after the takeover"
echo "the new build read the login, $((SECONDS - started)) s, no dialog"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "credential-key.migration is left behind"
[ "$(cat "$HOME/.omp/credential-key.team")" = "$new_team" ] || fail "credential-key.team does not record $new_team"
new_key="$(limited 60 "${new[@]}" auth key 2>/dev/null)" || fail "the new build cannot read the key with omp auth key"
[ "$new_key" = "$old_key" ] || fail "the vault holds another key than the one the old build stored"
echo "the vault entry, now stored by the new build, holds the old build's key; its partition list:"
security dump-keychain -a "$keychain" | grep -E 'teamid:|"svce"' || true

echo "--- later processes stop at credential-key.team: a tripwire in the reader's place must not run"
printf '#!/bin/sh\ntouch "%s"\nexit 1\n' "$work/reader-ran" >"$reader"
chmod 0755 "$reader"
limited 60 "${new[@]}" auth export >"$work/again.json" || fail "the new build failed on its second start"
grep -q "$secret" "$work/again.json" || fail "the new build does not read the login on its second start"
[ ! -e "$work/reader-ran" ] || fail "the second start ran the previous team's omp again"

echo "--- with no previous team's omp, a start that finds the entry already its own records credential-key.team"
rm -f "$reader" "$HOME/.omp/credential-key.team"
limited 60 "${new[@]}" auth export >"$work/unmarked.json" ||
	fail "the new build failed or hung (a dialog) on its own entry with no credential-key.team"
grep -q "$secret" "$work/unmarked.json" || fail "the new build does not read the login with no credential-key.team"
[ "$(cat "$HOME/.omp/credential-key.team" 2>/dev/null)" = "$new_team" ] ||
	fail "credential-key.team does not record $new_team for an entry the new build already holds"

echo "--- the key migrate-credential-key.sh export saves is imported on the next start, reader or not"
rm -f "$reader" "$HOME/.omp/credential-key.team"
(umask 077 && printf '%s\n' "$old_key" >"$HOME/.omp/credential-key.migration")
security delete-generic-password -s sh.omp.agent -a credential-key >/dev/null
limited 60 "${new[@]}" auth export >"$work/pending.json" || fail "the new build failed importing credential-key.migration"
grep -q "$secret" "$work/pending.json" || fail "the new build does not read the login after importing credential-key.migration"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "credential-key.migration is left behind"

echo "--- a saved key that differs from the entry's is set aside, never stored"
stale_key="$(openssl rand -base64 32)"
(umask 077 && printf '%s\n' "$stale_key" >"$HOME/.omp/credential-key.migration")
limited 60 "${new[@]}" auth export >"$work/stale.json" || fail "the new build failed with a stale credential-key.migration"
grep -q "$secret" "$work/stale.json" || fail "the new build does not read the login with a stale credential-key.migration"
[ "$(limited 60 "${new[@]}" auth key 2>/dev/null)" = "$old_key" ] || fail "the stale key replaced the vault's key"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "the stale credential-key.migration is still pending"
grep -qxF "$stale_key" "$HOME"/.omp/credential-key.migration.stale-* || fail "the stale key was not kept aside"

echo "--- with no reader, a saved key that does not open every sealed login leaves the other team's entry alone"
security delete-generic-password -s sh.omp.agent -a credential-key >/dev/null
rm -rf "$HOME/.omp"
secret2="sk-key-migration-$(uuidgen)"
printf '{"version":1,"credentials":[{"provider":"spare-key-migration","credential":{"type":"api_key","key":"%s"}}]}\n' \
	"$secret2" >"$work/login2.json"
OMP_AUTH_ENCRYPT=true limited 120 "$stock" auth import "$work/login2.json"
stock_key="$(limited 60 "$stock" auth key 2>/dev/null)" || fail "the stock build cannot read the key it stored"
[ "$stock_key" != "$old_key" ] || fail "the stock build reused the earlier key"
(umask 077 && printf '%s\n' "$old_key" >"$HOME/.omp/credential-key.migration")
rc=0
limited 45 "${new[@]}" auth export >"$work/refused.json" 2>/dev/null || rc=$?
! grep -q "$secret2" "$work/refused.json" || fail "the new build read the login with a key that does not open it"
[ "$(limited 60 "$stock" auth key 2>/dev/null)" = "$stock_key" ] || fail "the stock build's entry was replaced"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "the refused key is still pending: every start would check it again"
grep -qxF "$old_key" "$HOME"/.omp/credential-key.migration.refused-* || fail "the refused key was not kept aside"
grep -hq "does not open the sealed credentials" "$HOME"/.omp/logs/omp.*.log ||
	fail "omp's log does not record the refusal: the run may have ended before the takeover"
echo "refused (exit $rc, logged); the stock entry is kept, the saved key set aside"

echo "--- a previous team's omp that fails is recorded: later starts skip it, another omp version and omp auth key run it again"
# Each start below ends waiting on the stock entry's dialog and is killed: what counts is what it did before.
printf '#!/bin/sh\ntouch "%s"\nexit 1\n' "$work/reader-ran" >"$reader"
chmod 0755 "$reader"
record="$HOME/.omp/credential-key.reader-failed"
limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
[ -e "$work/reader-ran" ] || fail "the new build did not try the previous team's omp"
[ -s "$record" ] || fail "the previous team's omp failed and $record does not record it"
[ "$(sed -n 2p "$record")" = "expires never" ] || fail "$record does not keep a real failure for good: $(sed -n 2p "$record")"
[ "$(stat -f %Lp "$record")" = 600 ] || fail "$record is mode $(stat -f %Lp "$record"), not 600"
rm "$work/reader-ran"
limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
[ ! -e "$work/reader-ran" ] || fail "the next start ran the previous team's omp that failed again"
sed -i '' '1s/^[^ ]*/0.0.0-earlier/' "$record"
limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
[ -e "$work/reader-ran" ] || fail "an omp of another version did not try the previous team's omp again"
rm "$work/reader-ran"
limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
[ ! -e "$work/reader-ran" ] || fail "the start after the version change ran the previous team's omp again"
limited 20 "${new[@]}" auth key >/dev/null 2>&1 || true
[ -e "$work/reader-ran" ] || fail "omp auth key did not try the previous team's omp again"
rm -f "$work/reader-ran" "$record"
echo "recorded once; the next start skipped it, another version and omp auth key ran it again"

echo "--- a previous team's omp killed by its 30 s timeout is skipped for a day only"
# exec: the reader's pid is sleep's own, so the kill at 30 s closes the pipes omp reads.
printf '#!/bin/sh\ntouch "%s"\nexec sleep 120\n' "$work/reader-ran" >"$reader"
chmod 0755 "$reader"
limited 60 "${new[@]}" auth export >/dev/null 2>&1 || true
[ -e "$work/reader-ran" ] || fail "the new build did not try the previous team's omp"
expiry="$(sed -n 's/^expires //p' "$record")"
case "$expiry" in
20[0-9][0-9]-*) ;;
*) fail "$record does not give the timed-out reader an expiry: '$expiry'" ;;
esac
[ "$(stat -f %Lp "$record")" = 600 ] || fail "$record is mode $(stat -f %Lp "$record"), not 600"
rm "$work/reader-ran"
limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
[ ! -e "$work/reader-ran" ] || fail "the start after the timeout ran the previous team's omp again within the day"
sed -i '' '2s/.*/expires 2000-01-01T00:00:00.000Z/' "$record"
limited 60 "${new[@]}" auth export >/dev/null 2>&1 || true
[ -e "$work/reader-ran" ] || fail "the previous team's omp was not run again once its timeout record expired"
rm -f "$work/reader-ran" "$record"
echo "timed out (record expires $expiry); the next start skipped it, and ran it again once the record expired"

echo "--- when the previous team's omp cannot read the entry, the saved key of the entry (migrate-credential-key.sh export from stock) is imported"
printf '#!/bin/sh\ntouch "%s"\nexit 1\n' "$work/reader-ran" >"$reader"
chmod 0755 "$reader"
(umask 077 && printf '%s\n' "$stock_key" >"$HOME/.omp/credential-key.migration")
limited 60 "${new[@]}" auth export >"$work/from-stock.json" || fail "the new build failed importing the stock build's key"
grep -q "$secret2" "$work/from-stock.json" || fail "the new build does not read the stock build's login"
[ "$(limited 60 "${new[@]}" auth key 2>/dev/null)" = "$stock_key" ] || fail "the vault does not hold the stock build's key"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "credential-key.migration is left behind"
[ -e "$work/reader-ran" ] || fail "the saved key was used before the previous team's omp was tried"

# Counts the lines of omp's logs holding $1.
logged() { cat "$HOME"/.omp/logs/omp.*.log 2>/dev/null | grep -cF -- "$1" || true; }

echo "--- a saved key is checked against every agent.db sharing the entry, wherever omp put it"
# ~/.omp keeps logins sealed under key S while the entry moves to key T, which seals logins in another agent dir and in
# the XDG data home: a saved S opens ~/.omp, and storing it in place of T would lose every login T seals.
unset XDG_DATA_HOME PI_CODING_AGENT_DIR
security delete-generic-password -s sh.omp.agent -a credential-key >/dev/null
rm -rf "$HOME/.omp" "$HOME/.local/share/omp" "$reader"
custom="$work/custom-agent"
xdg_db="$HOME/.local/share/omp/agent.db"
for n in 3 4 5; do
	printf '{"version":1,"credentials":[{"provider":"spare-key-migration","credential":{"type":"api_key","key":"sk-key-migration-%s-%s"}}]}\n' \
		"$n" "$(uuidgen)" >"$work/login$n.json"
done
secret4="$(sed -n 's/.*"key":"\([^"]*\)".*/\1/p' "$work/login4.json")"
OMP_AUTH_ENCRYPT=true limited 120 "$stock" auth import "$work/login3.json"
s_key="$(limited 60 "$stock" auth key 2>/dev/null)" || fail "the stock build cannot read the key it stored"
t_key="$(openssl rand -base64 32)"
PI_CODING_AGENT_DIR="$custom" limited 60 "$stock" auth key "$t_key" >/dev/null 2>&1 || fail "the stock build did not take key T"
PI_CODING_AGENT_DIR="$custom" OMP_AUTH_ENCRYPT=true limited 120 "$stock" auth import "$work/login4.json"
mkdir -p "$(dirname "$xdg_db")"
XDG_DATA_HOME="$HOME/.local/share" OMP_AUTH_ENCRYPT=true limited 120 "$stock" auth import "$work/login5.json"
for db in "$custom/agent.db" "$xdg_db"; do
	[ "$(sqlite3 "$db" "SELECT count(*) FROM auth_credentials WHERE salt IS NOT NULL")" -ge 1 ] ||
		fail "the stock build stored no sealed login in $db: the test would prove nothing"
done
[ "$(limited 60 "$stock" auth key 2>/dev/null)" = "$t_key" ] || fail "the entry does not hold key T"

echo "the new build records the agent dir it loads the vault key for"
PI_CODING_AGENT_DIR="$custom" limited 20 "${new[@]}" auth export >/dev/null 2>&1 || true
grep -qxF "$custom/agent.db" "$HOME/.omp/credential-key.dbs" || fail "credential-key.dbs does not record $custom/agent.db"

# Saves S as migrate-credential-key.sh export would, runs the new build from ~/.omp with no previous team's omp, and
# checks the refusal named $1, kept the entry and set S aside.
refused_by() {
	rm -f "$HOME"/.omp/credential-key.migration.refused-*
	(umask 077 && printf '%s\n' "$s_key" >"$HOME/.omp/credential-key.migration")
	limited 30 "${new[@]}" auth export >/dev/null 2>&1 || true
	[ "$(limited 60 "$stock" auth key 2>/dev/null)" = "$t_key" ] || fail "the entry holding key T was replaced"
	[ "$(logged "$1")" -ge 1 ] || fail "omp's log does not record a refusal naming: $1"
	[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "the refused key is still pending"
	grep -qxF "$s_key" "$HOME"/.omp/credential-key.migration.refused-* || fail "the refused key was not kept aside"
}
# A database no omp holds open: what its last writer left beside it decides whether a read-only open works.
echo "$(dirname "$xdg_db") holds: $(ls "$(dirname "$xdg_db")" | tr '\n' ' ')"
refused_by "does not open the sealed credentials in $xdg_db"
echo "refused: S does not open the XDG data home's login"
grep -hF "a read-only open failed" "$HOME"/.omp/logs/omp.*.log || echo "no read-only open failed"
mv "$HOME/.local/share/omp" "$work/xdg-aside"
refused_by "does not open the sealed credentials in $custom/agent.db"
echo "refused: S does not open the login of the agent dir credential-key.dbs records"

echo "--- an agent.db that cannot be read refuses the saved key once, and later starts do not check it again"
broken="$HOME/.omp/profiles/broken/agent/agent.db"
mkdir -p "$(dirname "$broken")"
printf 'not a database, only bytes that look like nothing sqlite wrote\n' >"$broken"
refused_by "cannot be checked against $broken, which cannot be read"
before="$(logged "cannot be checked against")"
limited 30 "${new[@]}" auth export >/dev/null 2>&1 || true
[ "$(logged "cannot be checked against")" = "$before" ] || fail "the next start checked the refused key again"
echo "refused once; the next start left it alone"
rm -rf "$HOME/.omp/profiles/broken"

echo "--- with the previous team's omp beside it, a saved key that does not open every login is set aside for the entry's"
cp "$stock" "$reader"
rm -f "$HOME"/.omp/credential-key.migration.*
(umask 077 && printf '%s\n' "$s_key" >"$HOME/.omp/credential-key.migration")
PI_CODING_AGENT_DIR="$custom" limited 120 "${new[@]}" auth export >"$work/with-reader.json" ||
	fail "the new build failed or hung (a dialog) taking over with the previous team's omp"
grep -q "$secret4" "$work/with-reader.json" || fail "the new build does not read the login key T seals"
[ "$(limited 60 "${new[@]}" auth key 2>/dev/null)" = "$t_key" ] || fail "the vault does not hold the entry's key T"
[ ! -e "$HOME/.omp/credential-key.migration" ] || fail "credential-key.migration is left behind"
grep -qxF "$s_key" "$HOME"/.omp/credential-key.migration.stale-* || fail "the mismatched saved key was not kept aside"

echo "--- no new key is created while a key waits in credential-key.migration"
security delete-generic-password -s sh.omp.agent -a credential-key >/dev/null
printf 'not-a-key\n' >"$HOME/.omp/credential-key.migration"
PI_CODING_AGENT_DIR="$work/fresh-agent" OMP_AUTH_ENCRYPT=true limited 60 "${new[@]}" auth import "$work/login.json" ||
	true
! security find-generic-password -s sh.omp.agent -a credential-key >/dev/null 2>&1 ||
	fail "a new key was created while credential-key.migration waits"
[ "$(cat "$HOME/.omp/credential-key.migration")" = not-a-key ] || fail "credential-key.migration was changed"
[ "$(logged "A credential master key waits in credential-key.migration")" -ge 1 ] ||
	fail "omp's log does not record the refusal to create a key"

echo "PASS: a $new_team build took over the key a $old_team build stored, with no Keychain dialog"
