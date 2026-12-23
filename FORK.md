# Les-Sherpas/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) carrying the patches Overlord needs from omp before
(or instead of) upstreaming them. It is public and a GitHub fork of upstream. The `(#N)` in the subjects of commits up to
d71d1a2f14 name pull requests of the private repository it replaced, since deleted: they are not this repository's pull
requests of the same number. omp is MIT licensed; `LICENSE` and its copyright lines stay as upstream wrote them, and
every fork build names the fork (`homepage`, `desc`) in its formula.

## Branches, versions, tags

| Thing | Value |
| --- | --- |
| `main` | Mirror of can1357 `main`, fast-forwarded by GitHub's fork sync (on `main` only; never sync `les-sherpas`). Upstream pull requests branch from it. Never commit to it. |
| `les-sherpas` | Default branch: the fork's own commits rebased weekly onto upstream `main` (see "Syncing with upstream"), plus the fork pull requests merged since. Pull requests target it. Its history is never rewritten: a rebase lands as a merge whose tree is the rebased branch, never as a force push. |
| Version | `<upstream>-spare.<n>`, e.g. `19.8.6-spare.1`, where `<upstream>` is the `version` field of the tree (upstream's last release on it); `<n>` restarts at 1 when a rebase brings a new upstream release. The branch keeps upstream's `version` fields: a release stamps the fork version at build time (`scripts/spare/version.ts`). |
| Release tag | `v<upstream>-spare.<n>` on a `les-sherpas` commit. Pushing it builds and publishes the release; `build-release.ts` also reads the upstream release tag `v<upstream>` from origin, so push that tag first if origin lacks it. |
| Patches | The commits of the last landing's rebased stack (`git log --no-merges <base>..<landing>^2`, the landing being the latest `Rebase fork onto upstream <base>` commit) plus `git log --no-merges <landing>..origin/les-sherpas`. |

A fork build (`PI_FORK=les-sherpas`, defined at compile time) never updates itself to a stock release: `omp update`
refuses and names the tap, and the startup check and auto-updater stand down (`packages/coding-agent/src/fork.ts`).

The branch was renamed from `spare-cycles` to `les-sherpas`. The released `19.4.9-spare.2` binary was compiled with
`PI_FORK=spare-cycles` and keeps that value; the next release is the first to carry `PI_FORK=les-sherpas`. Any non-empty
value gives the same behaviour.

## Install

The tap is private (`Les-Sherpas/homebrew-tap`); brew downloads with the GitHub token it already has
(`HOMEBREW_GITHUB_API_TOKEN`, gh, or the keychain).

```sh
brew uninstall can1357/tap/omp          # both formulae install bin/omp
brew install les-sherpas/tap/omp        # brew upgrade keeps it on the fork from then on
omp --version                            # omp/19.4.9-spare.1
```

Back to stock: `brew uninstall les-sherpas/tap/omp && brew install can1357/tap/omp`.

## Gate

`bash scripts/spare/gate.sh`: `bun run check:ts` plus the tests of what the stack changes, then `cargo check`, `go build`/`go vet` and an import of the Rust, Go and Python RPC SDKs, then the tests of the stack's `crates/natives` changes on a host addon built from the tree (`bun --cwd=packages/natives run build`: cargo, the `rust-toolchain.toml` nightly, cmake and ninja); `gate.sh ts|rust|go|python|natives` runs one section. Its tests, like every `bun run test` chunk, run through `scripts/hermetic-test-env.ts` (a fresh HOME, no `PI_*`/`OMP_*` variable, no credential), so a gate run inside an omp session never reaches that session's agent dir, MCP servers or daemon; run a single test file the same way: `bun scripts/hermetic-test-env.ts bun test <file>`.
`.github/workflows/fork-check.yml` runs it on every pull request into `les-sherpas` and every push to it, one job per
section, each in an image carrying its toolchain (see "GitHub Actions").

## GitHub Actions

The repository is public, so GitHub's standard hosted runners cost nothing; the fork uses only those (`ubuntu-latest`,
`macos-15`): larger runners are billed even on a public repository.

- **The fork's workflows** are `.github/workflows/fork-*.yml`: `fork-check.yml` (the gate) and `fork-release.yml` (see
  "Release"). The repository's Actions settings require actions pinned by commit SHA and allow only GitHub-owned ones and
  `oven-sh/setup-bun`.
- **Upstream's workflows** (`ci.yml`, `nix.yml`, `bun-cache-warm.yml`, `stale.yml`, …) stay in the tree unchanged, for
  clean rebases, and are disabled on the repository (`disabled_manually`): `scripts/spare/disable-upstream-workflows.sh`
  disables every active workflow under `.github/workflows/` not named `fork-*`. A disabled workflow stays disabled across
  pushes, so only a workflow upstream adds needs it: run it after a fork sync of `main` and after a rebase lands on
  `les-sherpas`. No file edit can neutralise them, since a push to `main` (upstream's mirror) runs
  upstream's own files. A new upstream workflow triggered by that very push may run once, before it is disabled. It
  cannot read the release secrets (environment `release`, see below), but it can read every organisation secret shared
  with this repository: `ANTHROPIC_API_KEY` today, which no fork workflow uses. An organisation secret should therefore
  exclude this public repository from its access.
- **Pull requests from forks** run `fork-check.yml` only: it reads no secret and its token is read-only
  (`permissions: contents: read`). No workflow uses `pull_request_target`.
- **Release secrets** live in the environment `release`, whose deployment policy admits only `v*-spare.*` tags and the
  `les-sherpas` branch; `fork-release.yml` alone uses it, triggered by a tag push (a tag ruleset lets only repository
  admins create, move or delete `v*-spare.*` tags) or by a manual run, which needs write access. Each secret reaches only
  the step that needs it: `HOMEBREW_TAP_TOKEN` (fine-grained PAT,
  `Les-Sherpas/homebrew-tap` only, contents read-write), `MACOS_SIGNING_P12` and `MACOS_SIGNING_P12_PASSWORD`,
  `APPLE_ID`, `APPLE_APP_PASSWORD` and `APPLE_TEAM_ID` (see "Signing and credentials"). No apt credential is on
  GitHub: the apt publish runs on Woodpecker (below).
- **Woodpecker** (`.woodpecker/`, repository 40 on ci.sherpas.com) runs `check.yaml`, duplicating `fork-check.yml`,
  which reads no secret, and `linux-apt.yaml`, the apt publish (see "apt"), on `v*-spare.*` tags only, never on manual
  runs, pushes or pull requests. Its secrets (event tag) are `sesame_client_publish`, the credential broker's handle for
  client `oh-my-pi:publish`, and `apt_cloudfront_distribution_id`. The build, the tap release, its dry run and a backfill of the debs are GitHub's.

## Release

```sh
git switch les-sherpas && git pull
git tag v19.4.9-spare.2 && git push origin v19.4.9-spare.2
```

`.github/workflows/fork-release.yml` builds it in two jobs, neither waiting on the other's platform:

- `linux` (`ubuntu-latest`) depends on nothing. It fetches the tag and refuses one off `les-sherpas`
  (`linux-release-tree.sh`, `check-tag.sh`), then gates and builds `omp-linux-x64` and `omp-linux-arm64` from the tag's
  tree (`linux-build.sh`). It packages the debs (`linux-deb.sh`, see "apt"), attaches binaries and debs to the tap's
  `omp-v<version>` release, which it creates, and publishes the debs to apt.
- `darwin` (`macos-15`) runs after it. It imports the Developer ID Application identity into a throwaway keychain
  (`import-signing-identity.sh`; see "Signing and credentials"), fetches the tags and refuses a tag off `les-sherpas`,
  installs pinned bun, gates, and builds and signs darwin-arm64 and darwin-x64 (`build-release.ts --targets
  darwin-arm64,darwin-x64` into `dist/spare/<version>/` with `SHA256SUMS`), and notarizes them (`notarize-darwin.sh`).
  Then `publish-tap.ts` uploads the darwin binaries to that release and writes `Formula/omp.rb` from
  `scripts/spare/omp.rb.template`, taking the Linux sha256 from the release's asset digests. Every script runs from the
  run's own checkout (`scripts/spare`, copied to `scripts/spare-pipeline` in the tag's tree after the tag's gate), so a
  manual run on `les-sherpas` tests the branch's scripts on an older tag. The `signing identity` step fails unless a
  scratch binary signed as `sign-darwin.ts` signs verifies with team `APPLE_TEAM_ID` and its Developer ID authority.
A darwin build, signing or notarization failure therefore never holds back the debs or the apt publish. A failed job is
re-run from the tag's run on GitHub.

A dry run builds a tag on both platforms, packages, signs and notarizes everything (notarizing changes no file and
publishes nothing), prints the formula, and attaches, uploads and publishes nothing:

```sh
gh workflow run fork-release.yml --repo Les-Sherpas/oh-my-pi --ref les-sherpas -f TAG=v19.4.9-spare.5 -f DRY_RUN=true
```

Before tagging, the same dry run takes a commit on `les-sherpas` and the version its tag will carry, so a release is
proven on both platforms before anything ships:

```sh
gh workflow run fork-release.yml --repo Les-Sherpas/oh-my-pi --ref les-sherpas \
  -f COMMIT=<full sha on les-sherpas> -f VERSION=19.7.0-spare.1 -f DRY_RUN=true
```

`check-release-commit.sh` refuses it with `DRY_RUN=false`, with `TAG` beside it, or for a `VERSION` already tagged. It
builds, gates, signs and notarizes exactly as the tag would, never reads the tap release (the debs are what this run
built), and prints the formula with placeholders for the Linux sha256. Then tag that commit as above.

By hand on a Mac that holds the Developer ID identity (all four targets, no Linux workflow):
`APPLE_TEAM_ID=2A799699M5 bun scripts/spare/build-release.ts 19.4.9-spare.2`, then `APPLE_ID=… APPLE_APP_PASSWORD=…
APPLE_TEAM_ID=2A799699M5 bash scripts/spare/notarize-darwin.sh dist/spare/19.4.9-spare.2`. `publish-tap.ts` then needs
the Linux binaries already on the tap release: `APPLE_TEAM_ID=2A799699M5 HOMEBREW_TAP_TOKEN=$(gh auth token -u <account
with tap write>) bun scripts/spare/publish-tap.ts 19.4.9-spare.2` (`--dry-run` prints the formula only).

Natives: while the stack changes no Rust, a release embeds upstream's published addons
(`@oh-my-pi/pi-natives-<platform>@<upstream>` from npm, integrity-checked, re-stamped with the fork version).
Once it changes `crates/`, `Cargo.toml` or `Cargo.lock`, `build-release.ts` builds every addon from the tree with
bazel (`scripts/bazel-natives.ts <target>`, so the runner needs `bazelisk`) and stamps it the same way. The patch that
does so today: the shared-group daemon sockets (`OMP_AGENT_DIR_SHARED_GROUP`).

## apt (Linux servers)

Servers install the fork from the private apt repository `https://apt.sherpas.com`, suite `omp`, component `main`,
architectures `amd64` and `arm64`, package `omp` (`/usr/bin/omp`), never from upstream. The Debian version is the fork
version as is (`19.4.9-spare.2`): `dpkg` orders it after `19.4.9-spare.1` and before `19.4.10-spare.1`.

On a release tag, `fork-release.yml`'s `linux` job builds the Linux binaries itself (see "Release") and `linux-deb.sh`
packages them as `omp_<version>_{amd64,arm64}.deb` with pinned nfpm (`scripts/spare/nfpm.yaml`).
A binary already attached to the release by an earlier run is packaged instead of the fresh build. Binaries and debs go
to the tap release `omp-v<version>`; `linux-deb.sh` uses `HOMEBREW_TAP_TOKEN`. Debs are immutable: a re-run skips an
identical deb and fails on different content.

The same tag starts the Woodpecker pipeline `.woodpecker/linux-apt.yaml` (`scripts/spare/linux-apt.sh`). It runs there
because GitHub-hosted runners cannot reach the credential broker (sesame), which serves
the tailnet alone. Unless the tap release already holds both debs, it follows `fork-release.yml`'s `linux` job through
GitHub's public Actions API (`scripts/spare/linux-apt-wait.sh`, up to 100 min; the repository's Woodpecker timeout is
120 min) and stops at once if that job fails. It then downloads the debs and checks them against
the release's sha256, adds them to the bucket's `pool/omp/`, rebuilds the indexes, has the broker's signing oracle sign
them (`sesame apt-sign`: the apt key never leaves the broker), verifies InRelease and Release.gpg against the pinned
public key `.woodpecker/sherpas-apt.asc` (fingerprint `A6D2F762384B4A56BE2A6CD5AE031DE1B9198EFD`), uploads and invalidates
CloudFront. The broker handle `sesame_client_publish` mints a 1 h token reading the tap, the ≤ 1 h credentials of the
AWS role `apt-publisher`, and the signatures. A signed Release is root on every server that trusts apt.sherpas.com, so
the broker signs only for a tag pipeline, and only once GitHub shows the `v*-spare.*` tag pointing at the pipeline's
commit on `les-sherpas`, whose ruleset must require a pull request (sesame README, "Trust chain").

Indexes retain the newest five versions per package and architecture plus the tag being published. The publisher does
not delete old debs from `pool/omp/`: cached indexes or a concurrent backfill can still reference them. Pool storage
and the volume downloaded on each publish grow with the number of retained versions.

Backfill of a tag released before this existed (or a failed publish): the manual run above with `-f DRY_RUN=false`
builds (or reuses the attached binaries) and attaches what is missing; the formula is still only printed. Then publish
to apt by restarting the tag's Woodpecker pipeline in repository 40 (a manual run holds no handle that signs).

## Signing and credentials

omp seals stored logins (provider OAuth, MCP OAuth, named secrets) under a master key in the login Keychain item
`sh.omp.agent` / `credential-key` (`packages/ai/src/auth/credential-cipher.ts`). That item is bound to the **Team ID and
designated requirement of the program that created it**: macOS opens it without a prompt only for the same team, and a
build with no Team ID (ad-hoc, every unsigned build) is refused the vault by omp itself and reads sealed rows as absent.
So an unsigned fork build, or a fork signed by another team than the stock one, cannot open anything the stock build sealed.

Every fork darwin binary is therefore signed by the Les Sherpas team (`2A799699M5`, the `APPLE_TEAM_ID` secret) with its
**Developer ID Application** certificate, identifier `omp-<target>`, hardened runtime, a secure timestamp and omp's
entitlements: the designated requirement stays identical across releases, so the Keychain access granted once survives
every upgrade. `scripts/spare/sign-darwin.ts` signs and verifies against `APPLE_TEAM_ID` (nothing in the tree names a
certificate or team); `build-release.ts` fails before compiling when no Developer ID Application identity of that team is
in the keychain search list, and `publish-tap.ts` refuses (dry run included) any darwin asset that is ad-hoc, signed by
another team, certificate type or identifier, or differs from `SHA256SUMS`. The release workflow imports the identity
from the secrets `MACOS_SIGNING_P12` (base64 .p12) and `MACOS_SIGNING_P12_PASSWORD` into a throwaway keychain made the
user's default and search list (`import-signing-identity.sh`, the pattern of `apple-actions/import-codesign-certs` and
fastlane's `setup_ci`, plus Apple's Developer ID G2 intermediate, pinned by SHA-256). That step takes the one Developer
ID Application identity the .p12 holds, refuses it unless its team is `APPLE_TEAM_ID`, and signs a scratch binary as the
build does, printing its authority and team; the keychain is deleted at the end of the job.

**Notarization.** `scripts/spare/notarize-darwin.sh` zips the signed binaries and submits them with `xcrun notarytool
submit --keychain-profile spare-notary --wait`. The profile holds `APPLE_ID`, `APPLE_TEAM_ID` and the app-specific
password `APPLE_APP_PASSWORD` (the credentials sherpas-flock notarizes with, same team): `notarytool store-credentials`
validates them with Apple and stores them in the throwaway signing keychain, reading the password at its own prompt from
stdin, so it never appears on a command line. It prints the notary log
and fails on any status but `Accepted`, then requires `spctl --assess --type install` to report `source=Notarized
Developer ID` for each binary. A bare Mach-O cannot be stapled (`stapler` takes only app bundles, disk images and
installer packages), so no ticket travels with the file: Gatekeeper fetches it online from Apple the first time a
quarantined omp runs. A Homebrew install carries no quarantine; a binary downloaded with a browser does, and opens
without a warning only while the Mac can reach Apple.

The certificate's renewal keeps the team, so it needs no migration; moving to another team does (below).

## Switching from stock

The stock item is owned by team `VTLHGQC72S`; the fork can neither read nor overwrite it (macOS blocks on a password
dialog), but `security` can delete it. `scripts/spare/migrate-credential-key.sh` moves the key without any dialog:

```sh
bash scripts/spare/migrate-credential-key.sh export     # STOCK omp installed: saves its key (0600), backs up agent.db
brew uninstall can1357/tap/omp && brew install les-sherpas/tap/omp
omp auth key >/dev/null                                 # a fork build after 19.4.9-spare.5 imports the saved key here
```

A fork build up to `19.4.9-spare.5` does not import by itself: run `bash scripts/spare/migrate-credential-key.sh import`
instead of the last line (it checks the fork is signed by a team, not stock's, and swaps the item). Nothing may run omp
between the export and the import. Rows that already became unreadable need a re-login: `/mcp reauth <name>`, `/login`.

## Switching signing team

Releases up to `19.4.9-spare.5` are signed by `G8B3Z5UKYV` ("Apple Development: Loup Peluso"); later ones by the Les
Sherpas team. macOS opens the item a `G8B3Z5UKYV` build stored silently only to that team, and nothing widens its access
without the login password, so only a `G8B3Z5UKYV` build can read the key. Homebrew cannot run one before an upgrade:
a formula has no pre-upgrade hook, and the sandbox of `install` and `post_install` denies any read of
`~/Library/Keychains`. The new build therefore takes the key over after the upgrade, on its first vault access, with no
dialog (`migrateVaultKey` in `packages/ai/src/auth/credential-cipher.ts`):

1. The formula installs the `19.4.9-spare.5` build, unchanged and still signed by `G8B3Z5UKYV`, as
   `libexec/omp-previous-signing-team` (resource `previous-signing-team`: that release's tap asset, pinned by sha256).
2. omp reads the item with Keychain dialogs turned off for its process. When only a dialog would open it, omp runs
   `omp-previous-signing-team auth key` in its own process group (the whole group killed after 30 s, its output no
   longer awaited, so nothing it started outlasts the timeout), saves the key to `~/.omp/credential-key.migration` (0600,
   flushed with its directory to the disk, `F_FULLFSYNC`), deletes the item with `security`, stores the key again as
   itself, checks the vault returns it, then removes the file. A key already saved there that differs from the one the
   old build reads is stale: it is moved to `credential-key.migration.stale-<time>`, never stored.
3. With no old build beside it, or one that fails (a stock item it cannot read either), a key that
   `migrate-credential-key.sh export` saved there is used only when it opens every sealed credential, at least one, in
   every agent.db that shares the item: the running one's, `~/.omp/agent/agent.db` and each profile's, the XDG data
   home's (`$XDG_DATA_HOME/omp`, `~/.local/share/omp`) and each profile's there, and every agent.db listed in
   `~/.omp/credential-key.dbs`, where omp records each one it loads the item's key for (a `PI_CODING_AGENT_DIR`
   elsewhere). An agent.db that cannot be read counts as one the key does not open. Otherwise the key is refused once:
   moved to `credential-key.migration.refused-<time>`, the item kept, the reason logged (`Kept the credential master
   key entry of another signing team`). While a key waits in `credential-key.migration`, omp never creates a new one.
4. `~/.omp/credential-key.team` then records the team holding the item, and later processes stop at that file. omp
   writes it whenever the item ends up its own: taken over, absent, or found already readable without a dialog, with or
   without the old build beside it. It stays absent while the item is still another team's, so a missing file means the
   key has not moved (or no signed macOS omp has started). A failure is logged (`Could not move the credential master
   key`, in `~/.omp/logs`) and retried by the next omp; the
   item is never deleted before the key it holds is known and saved. An old build that fails is recorded in
   `~/.omp/credential-key.reader-failed` (mode 0600), with this omp's version and the old build's size and time: later
   starts of the same omp skip it instead of waiting up to 30 s each, and go on as in step 3 without it. A newer omp, a
   reinstalled old build, or `omp auth key` runs it again. An old build killed by its 30 s timeout (a Keychain still
   locked at boot) is skipped for a day only, then run again; a record expiring more than a day ahead counts as none.
   An old build that prints its key as the timer fires is not a timeout: the key is used.

An omp up to `19.4.9-spare.5` records no agent.db: on a Mac upgrading without the tap, add the path of any agent.db
outside the places listed in step 3 to `~/.omp/credential-key.dbs`, one per line, before the first start.

The upgrade, in order:

```sh
brew update
brew upgrade les-sherpas/tap/omp
omp auth key >/dev/null       # first start: moves the key, and must not ask for a password
```

If it asks for one, or the log reports the failure, deny the dialog and give omp the key by hand from the old build the
formula installed, then start omp again:

```sh
(umask 077 && "$(brew --prefix les-sherpas/tap/omp)/libexec/omp-previous-signing-team" auth key >~/.omp/credential-key.migration)
omp auth key >/dev/null
```

A Mac that upgrades without the tap exports first, the `G8B3Z5UKYV` build still installed:
`bash scripts/spare/migrate-credential-key.sh export`, then the upgrade, then `omp auth key >/dev/null`.

The resource costs every darwin install one more ~300 MB download and keg file. Remove it from `omp.rb.template` once
every Mac that ran a `G8B3Z5UKYV` build has started a later one (its `~/.omp/credential-key.team` reads `2A799699M5`).

`.github/workflows/fork-key-migration.yml` tests the takeover on a macOS runner with no secret: the stock `v19.4.9`
build (team `VTLHGQC72S`) stores a sealed login, and this tree, run by the signed `bun` (another team), must read it with
the stock build in the reader's place and no dialog (`scripts/spare/test-key-migration-macos.sh`).

## Syncing with upstream

Every Wednesday a worker rebases the fork's own commits onto upstream `main` (Overlord schedule
`omp-fork-weekly-rebase`) and keeps only what is original to the fork:

```sh
bash scripts/spare/rebase-upstream.sh 2026-12-20   # the date names the branches; default today
```

1. It lists the fork's commits (see "Patches" above) and cherry-picks them (`-x`) onto `upstream/main` on
   `spare-rebase/<date>`. A commit upstream already carries becomes empty and is dropped. Resolve conflicts keeping every
   fork feature (`git cherry-pick --continue`). A commit whose change upstream shipped another way (the same fix or
   feature, written differently) is dropped by hand (`git cherry-pick --skip`), keeping upstream's; one only partly
   covered is reduced to its original part. Nothing new upstream and nothing to drop: no branch, no pull request.
2. Use the Bun version in `.bun-version`; keep the two Bun container pins in `fork-check.yml` and Woodpecker's
   `check.yaml` in sync. Run `bun install --frozen-lockfile`, `bun run gen:rpc` when the wire moved, and
   `bash scripts/spare/gate.sh`. Fix what the rebase broke in new commits on top.
3. Push `spare-rebase/<date>` and open a pull request into `les-sherpas` for review and CI only (never merged). Its body
   lists the new upstream base, each dropped commit with the upstream commit that covers it, each reduced commit, the
   conflicts and their resolutions, and upstream's user-visible changes to rpc mode, the daemon, MCP, credentials and
   the TUI.
4. Land it: `spare-land/<date>` points at `git commit-tree <tree of spare-rebase/<date>> -p origin/les-sherpas -p
   spare-rebase/<date> -m "Rebase fork onto upstream <full sha>"`, a fast-forward of `les-sherpas` whose tree is the
   rebased branch. Its pull request merges with a merge commit, never a squash. After it merges, `git diff
   origin/les-sherpas spare-rebase/<date>` is empty; both branches are then deleted.
5. Run `disable-upstream-workflows.sh` if upstream added a workflow. A release is a separate step (see "Release").

Up to `v19.6.0-spare.2` the stack was rebased with force pushes; from #23 to the first weekly rebase it was synced by
merge commits. Those commits stay in the history as they are.
