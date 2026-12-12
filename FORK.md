# Les-Sherpas/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) carrying the patches Overlord needs from omp before
(or instead of) upstreaming them. It is public and a GitHub fork of upstream. The `(#N)` in the subjects of commits up to
d71d1a2f14 name pull requests of the private repository it replaced, since deleted: they are not this repository's pull
requests of the same number. omp is MIT licensed; `LICENSE` and its copyright lines stay as upstream wrote them, and
every fork build names the fork (`homepage`, `desc`) in its formula.

## Branches, versions, tags

| Thing | Value |
| --- | --- |
| `main` | Mirror of can1357 `main`, fast-forwarded by `scripts/spare/rebase-onto.sh` (or GitHub's fork sync on `main` only; never sync `les-sherpas`). Upstream pull requests branch from it. Never commit to it. |
| `les-sherpas` | Default branch: the upstream release tag the installed omp runs (`v19.4.9`) plus the patch stack, one commit per merged pull request. Pull requests target it. |
| Version | `<upstream>-spare.<n>`, e.g. `19.4.9-spare.1`; `<n>` restarts at 1 on each upstream release. The branch keeps upstream's `version` fields: a release stamps the fork version at build time (`scripts/spare/version.ts`). |
| Release tag | `v<upstream>-spare.<n>` on a `les-sherpas` commit. Pushing it builds and publishes the release. |
| Patches | `git log v19.4.9..origin/les-sherpas` (the upstream tag the stack sits on). |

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

`bash scripts/spare/gate.sh`: `bun run check:ts` plus the tests of what the stack changes, then `cargo check`, `go build`/`go vet` and an import of the Rust, Go and Python RPC SDKs (`gate.sh ts|rust|go|python` runs one section). Its tests, like every `bun run test` chunk, run through `scripts/hermetic-test-env.ts` (a fresh HOME, no `PI_*`/`OMP_*` variable, no credential), so a gate run inside an omp session never reaches that session's agent dir, MCP servers or daemon; run a single test file the same way: `bun scripts/hermetic-test-env.ts bun test <file>`.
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
  pushes, so only a workflow upstream adds needs it: `rebase-onto.sh` runs it after pushing `main` and prints it again
  after the `les-sherpas` force push. No file edit can neutralise them, since a push to `main` (upstream's mirror) runs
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
  `APT_SIGNING_KEY`, `APT_AWS_ACCESS_KEY_ID`, `APT_AWS_SECRET_ACCESS_KEY`, `APT_CLOUDFRONT_DISTRIBUTION_ID`.
- **Woodpecker** (`.woodpecker/`, repository 40 on ci.sherpas.com) built everything before. `check.yaml` still runs on
  pull requests; `linux-deb.yaml` and `release.yaml` run on manual runs only (a release tag is GitHub's alone, so the two
  never publish the same release). `.woodpecker/`, `scripts/spare/gh-app-token.sh` and linux-deb.sh's GitHub App branch
  go once a release published by GitHub Actions has succeeded.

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
- `darwin` (`macos-15`) runs after it. It imports the signing identity into a throwaway keychain
  (`import-signing-identity.sh`; see "Signing and credentials"), fetches the tags and refuses a tag off `les-sherpas`,
  installs pinned bun, gates, and builds and signs darwin-arm64 and darwin-x64 (`scripts/spare/build-release.ts
  --targets darwin-arm64,darwin-x64` into `dist/spare/<version>/` with `SHA256SUMS`). Then
  `scripts/spare/publish-tap.ts` uploads the darwin binaries to that release and writes `Formula/omp.rb` from
  `scripts/spare/omp.rb.template`, taking the Linux sha256 from the release's asset digests. Its `fetch` step runs
  `check-tag.sh` from the run's checkout and its `signing identity` step runs before the tag's tree is checked out, so a
  manual run on `les-sherpas` tests the branch's checks on an older tag. That step fails unless a scratch binary signed as
  `sign-darwin.ts` signs verifies with the fork's team.
A darwin build or signing failure therefore never holds back the debs or the apt publish. A failed job is re-run from
the tag's run on GitHub.

A dry run builds a tag on both platforms, packages and signs everything, prints the formula, and attaches, uploads and
publishes nothing:

```sh
gh workflow run fork-release.yml --repo Les-Sherpas/oh-my-pi --ref les-sherpas -f TAG=v19.4.9-spare.5 -f DRY_RUN=true
```

By hand on a Mac (all four targets, no Linux workflow): `bun scripts/spare/build-release.ts 19.4.9-spare.2`. `publish-tap.ts`
then needs the Linux binaries already on the tap release: `HOMEBREW_TAP_TOKEN=$(gh auth token -u <account with tap
write>) bun scripts/spare/publish-tap.ts 19.4.9-spare.2` (`--dry-run` prints the formula only).

Natives: the stack changes no Rust, so a release embeds upstream's published addons
(`@oh-my-pi/pi-natives-<platform>@<upstream>` from npm, integrity-checked, re-stamped with the fork version).
`build-release.ts` refuses a stack that changes `crates/`, `Cargo.toml` or `Cargo.lock`; such a patch must first
teach it to build the natives from source.

## apt (Linux servers)

Servers install the fork from the private apt repository `https://apt.sherpas.com`, suite `omp`, component `main`,
architectures `amd64` and `arm64`, package `omp` (`/usr/bin/omp`), never from upstream. The Debian version is the fork
version as is (`19.4.9-spare.2`): `dpkg` orders it after `19.4.9-spare.1` and before `19.4.10-spare.1`.

On a release tag, `fork-release.yml`'s `linux` job builds the Linux binaries itself (see "Release") and `linux-deb.sh`
packages them as `omp_<version>_{amd64,arm64}.deb` with pinned nfpm (`scripts/spare/nfpm.yaml`).
A binary already attached to the release by an earlier run is packaged instead of the fresh build. Binaries and debs go
to the tap release `omp-v<version>`. The job's next step, `publish to the apt repository`
(`scripts/spare/linux-apt.sh`, twin of Mimic's and Overlord's), takes those debs from the workspace's `dist/`, adds them to
the bucket's `pool/omp/`, rebuilds and signs the indexes, and invalidates CloudFront. Being a step of the same job, a dry
run, which attaches nothing, still builds and signs the apt indexes from the very debs a tag would publish. Debs are
immutable: a re-run skips an identical deb and fails on different content. `linux-deb.sh` uses `HOMEBREW_TAP_TOKEN`; the
apt step alone `APT_SIGNING_KEY`, `APT_AWS_ACCESS_KEY_ID`, `APT_AWS_SECRET_ACCESS_KEY` and
`APT_CLOUDFRONT_DISTRIBUTION_ID`.

Backfill of a tag released before this existed (or a failed publish): the manual run above with `-f DRY_RUN=false`
builds (or reuses the attached binaries), attaches what is missing and publishes to apt; the formula is still only
printed.

## Signing and credentials

omp seals stored logins (provider OAuth, MCP OAuth, named secrets) under a master key in the login Keychain item
`sh.omp.agent` / `credential-key` (`packages/ai/src/auth/credential-cipher.ts`). That item is bound to the **Team ID and
designated requirement of the program that created it**: macOS opens it without a prompt only for the same team, and a
build with no Team ID (ad-hoc, every unsigned build) is refused the vault by omp itself and reads sealed rows as absent.
So an unsigned fork build, or a fork signed by another team than the stock one, cannot open anything the stock build sealed.

Every fork darwin binary is therefore signed by team `G8B3Z5UKYV` ("Apple Development: Loup Peluso (J7X92RUMDZ)") with
identifier `omp-<target>`, hardened runtime and omp's entitlements: the designated requirement stays identical across
releases, so the Keychain access granted once survives every upgrade. `scripts/spare/sign-darwin.ts` signs and verifies;
`build-release.ts` fails before compiling when the identity is missing, and `publish-tap.ts` refuses (dry run included) any
darwin asset that is ad-hoc, signed by another team or identifier, or differs from `SHA256SUMS`. The release workflow
imports the identity from the secrets `MACOS_SIGNING_P12` (base64 .p12) and `MACOS_SIGNING_P12_PASSWORD` into a throwaway
keychain made the user's default and search list (`import-signing-identity.sh`, the pattern of
`apple-actions/import-codesign-certs` and fastlane's `setup_ci`, plus Apple's WWDR G3 intermediate and a signing probe),
deleted at the end of the job. By hand on a Mac that holds the identity nothing is needed beyond the build.

An Apple Development certificate is enough for a Homebrew install (formula downloads carry no quarantine) on Macs that
trust it. It expires on 2027-11-29; the Keychain requirement names the certificate's CN and the Team ID, both unchanged by a
renewal of the same account, so renewing needs no migration. Moving to another team or account does: re-run the migration.

## Switching from stock

The stock item is owned by team `VTLHGQC72S`; the fork can neither read nor overwrite it (macOS blocks on a password
dialog), but `security` can delete it. `scripts/spare/migrate-credential-key.sh` moves the key without any dialog:

```sh
bash scripts/spare/migrate-credential-key.sh export     # STOCK omp installed: saves its key (0600), backs up agent.db
brew uninstall can1357/tap/omp && brew install les-sherpas/tap/omp
bash scripts/spare/migrate-credential-key.sh import     # checks the fork is signed by G8B3Z5UKYV, swaps the Keychain item
```

Nothing may run the stock omp between the two steps. Rows that already became unreadable need a re-login: `/mcp reauth <name>`, `/login`.

## Moving to a new upstream release

```sh
bash scripts/spare/rebase-onto.sh v19.4.10
```

It fast-forwards origin's `main` to upstream `main`, pushes the new tag, and rebases the stack onto it on a
`spare-rebase/<tag>` branch. Resolve conflicts (`git rebase --continue`), then run the steps it prints: gate, archive the
old stack as `spare-archive/<old tag>`, force-push the new stack to `les-sherpas` (the one force push of the routine,
lease-pinned), tag `v19.4.10-spare.1`. Rebase onto the release the stock tap ships (`brew info can1357/tap/omp`), not
upstream `main`.
