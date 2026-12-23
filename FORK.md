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
`.github/workflows/fork-check.yml` keeps the Linux TS, source-built native addon and SDK checks and runs the read-only
`fork-darwin-preflight.yml` alongside them on `macos-15`. It tests the same PR merge SHA as the Linux jobs, with the
tree's Bun pin and host addon. It requires successful finishes for the synchronized Codex SSE and WebSocket cancellation
cases and RPC receipt E2E, plus a system-Bash APT receipt acceptance fixture and rejection of a real ad-hoc Mach-O
by the fork's signing verifier. A skip is not a pass.

## GitHub Actions

The repository is public, so GitHub's standard hosted runners cost nothing; the fork uses only those (`ubuntu-latest`,
`macos-15`): larger runners are billed even on a public repository.

- **The fork's workflows** are `.github/workflows/fork-*.yml`. The repository's Actions settings require actions pinned
  by commit SHA and allow only GitHub-owned ones and `oven-sh/setup-bun`.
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

`fork-release.yml` resolves the tag or dry-run commit once and verifies that it is on `les-sherpas`. For tag pushes it
also checks the push SHA against the live tag. Both platforms check out that immutable SHA; later builds use that SHA
and the same pinned upstream comparison commit, never a fresh lookup of the release tag.

- `linux-preflight` runs the full source TS gate on `ubuntu-latest`. `darwin-preflight` runs the same reusable
  `macos-15` check as PRs. Manual TAG runs of historical releases older than `19.8.11` run their own full macOS TS gate:
  those sources may predate RPC receipts or the fork's signing verifier, which is reported, not counted as a pass.
- After green preflights, Linux builds and packages its binaries and debs while macOS runs the full Darwin TS gate
  (already done for historical tags), verifies the Developer ID Application identity, builds, signs and notarizes.
  Neither build waits for the other. The Darwin build uses the workflow's signing scripts with the release's tree.
- `publish-linux` joins both builds. It rechecks the live tag and binds the four Linux assets to the commit in
  `release-sha256.json`, then attaches the binaries and debs to the tap release. `publish-tap` runs on macOS only on
  a tag push; it re-verifies the signed binaries and checks the actual Linux asset digests against the digests
  verified by `publish-linux` before moving `Formula/omp.rb`. Woodpecker is the only APT publisher.
- For a partial upload, rerun failed jobs in the original run to retain the staged artifacts. Rebuilt binaries
  need not be byte-identical; a full rerun may reuse already attached assets only when attested for the same commit
  and digests. If GitHub left an empty asset in `starter` state, only the release owner may clear that empty record
  before rerunning failed jobs; never replace an uploaded asset. A legacy asset without proof must match the fresh
  gated build byte-for-byte; never re-attest differing bytes or overwrite them under the same version.

A dry run builds a tag on both platforms, packages, signs and notarizes everything (notarizing changes no file),
and prints the formula. Neither platform uploads workflow artifacts; neither publication job runs.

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

### Release gate changes

1. Reproduce the failure locally on the focused paths. Make a negative control fail for the intended missing progress,
   broken cancellation/cleanup, wrong ref or stale artifact; remove the injection and verify the corresponding positive
   case before pushing. Use `actionlint`, shell syntax checks and the fork gate. Linux is not evidence of Darwin.
2. Open one protected PR into `les-sherpas`. Batch review fixes in one push rather than publishing intermediate
   fixture attempts. Require the GitHub checks (including real macOS), Woodpecker and the final owner OCR delegate
   verdict on the exact PR head before protected merge readiness; keep holds and cancellation active.
3. The release owner separately dry-runs the exact merged commit and an untagged version. Verify the resolved SHA
   logged by both preflights, source builds on the right runners, successful packaging and notarization, and skipped
   artifact uploads and publication jobs. An older tag, a PR head or a diagnostic SHA is not this proof.
4. Record the PR/Actions links, PR native runner labels, candidate pushes, cancelled runs and their runner minutes,
   and run creation to first Linux/Darwin test verdict (include queue time). If the old job bundled the gate and build,
   use the test verdict in its logs rather than the build job's end. Keep the exact-head and merged dry-run evidence
   in the change record.

Baseline: [PR #42's final GitHub run](https://github.com/Les-Sherpas/oh-my-pi/actions/runs/51362977530) ran all five jobs,
including `natives`, on `ubuntu-latest`. The stabilization followed the first green with nine reviewed fixture pushes
and eight cancellations (62m31s across jobs cancelled after starting). In the
[previous release dry run](https://github.com/Les-Sherpas/oh-my-pi/actions/runs/51313942893)
the Linux TS gate reported green 5m03s after run creation. The Linux job then finished at 55m42s (55m31s on its
runner); the Darwin gate reported red at 61m45s (5m49s on its runner).
[PR #43's first candidate](https://github.com/Les-Sherpas/oh-my-pi/actions/runs/51375624055) tested the same merge SHA on
`macos-15` (Darwin arm64 verdict at 34s) and `ubuntu-latest` (Linux TS verdict at 2m53s); the source-native Linux job
remained separate. These are PR verdicts, not a release dry run.

Natives: while the stack changes no Rust, a release embeds upstream's published addons
(`@oh-my-pi/pi-natives-<platform>@<upstream>` from npm, integrity-checked, re-stamped with the fork version).
Once it changes `crates/`, `Cargo.toml` or `Cargo.lock`, `build-release.ts` builds every addon from the tree with
bazel (`scripts/bazel-natives.ts <target>`, so the runner needs `bazelisk`) and stamps it the same way. The patch that
does so today: the shared-group daemon sockets (`OMP_AGENT_DIR_SHARED_GROUP`).

## apt (Linux servers)

Servers install the fork from the private apt repository `https://apt.sherpas.com`, suite `omp`, component `main`,
architectures `amd64` and `arm64`, package `omp` (`/usr/bin/omp`), never from upstream. The Debian version is the fork
version as is (`19.4.9-spare.2`): `dpkg` orders it after `19.4.9-spare.1` and before `19.4.10-spare.1`.

Pinned nfpm (`scripts/spare/nfpm.yaml`) packages the verified Linux binaries as `omp_<version>_{amd64,arm64}.deb`.
The joined `publish-linux` job attaches them to the tap release `omp-v<version>` only after both platform builds succeed.

The same tag starts Woodpecker's `.woodpecker/linux-apt.yaml` because GitHub-hosted runners cannot reach sesame on the
tailnet. APT requires the tap's `release-sha256.json` to name this exact tag and pipeline SHA. Both debs must have
the attested GitHub asset digests and match those digests when downloaded. Names alone grant nothing. While proof is
pending, `linux-apt-wait.sh` follows the exact tag-push `publish-linux` job via GitHub's public API (up to 100 min;
Woodpecker timeout 120 min) and stops if that job fails. A queue or long notarization can outlast the wait. Once
`publish-linux` is green, restart the original tag pipeline; the valid receipt avoids waiting again. The 20-minute
reserve is for index signing, uploads and CloudFront invalidation, not another build or notary attempt.
After validation Woodpecker adds the debs to `pool/omp/`,
rebuilds the indexes, has the broker's signing oracle sign
them (`sesame apt-sign`: the apt key never leaves the broker), verifies InRelease and Release.gpg against the pinned
public key `.woodpecker/sherpas-apt.asc` (fingerprint `A6D2F762384B4A56BE2A6CD5AE031DE1B9198EFD`), uploads and invalidates
CloudFront. The broker handle `sesame_client_publish` mints a 1 h token reading the tap, the ≤ 1 h credentials of the
AWS role `apt-publisher`, and the signatures. A signed Release is root on every server that trusts apt.sherpas.com, so
the broker signs only for a tag pipeline, and only once GitHub shows the `v*-spare.*` tag pointing at the pipeline's
commit on `les-sherpas`, whose ruleset must require a pull request (sesame README, "Trust chain").

Indexes retain the newest five versions per package and architecture plus the tag being published. The publisher does
not delete old debs from `pool/omp/`: cached indexes or a concurrent backfill can still reference them. Pool storage
and the volume downloaded on each publish grow with the number of retained versions.

Backfill of a failed publish: the protected manual TAG run with `-f DRY_RUN=false` can attach missing attested Linux
assets. It does not update the formula. Restart the tag's Woodpecker pipeline in repository 40 for APT; manual
Woodpecker runs cannot sign. A historical tag's Woodpecker pipeline runs its frozen tree: restarting it does not
retrofit the new consumer. If old assets differ from the gated build and have no source attestation, do not bypass the
check or replace them; release a fresh version through the protected lane.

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
