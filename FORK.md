# Les-Sherpas/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) carrying the patches Overlord needs from omp before
(or instead of) upstreaming them. omp is MIT licensed; `LICENSE` and its copyright lines stay as upstream wrote them,
and every fork build names the fork (`homepage`, `desc`) in its formula.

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

`bash scripts/spare/gate.sh`: `bun run check:ts` plus the tests of what the stack changes, then `cargo check`, `go build`/`go vet` and an import of the Rust, Go and Python RPC SDKs (`gate.sh ts|rust|go|python` runs one section). Its tests, like every `bun run test` chunk, run through `scripts/hermetic-test-env.ts` (a fresh HOME, no `PI_*`/`OMP_*` variable, no credential), so a gate run inside an omp session never reaches that session's agent dir, MCP servers or daemon; run a single test file the same way: `bun scripts/hermetic-test-env.ts bun test <file>`. Woodpecker
(`.woodpecker/check.yaml`, ci.sherpas.com) runs it on every pull request; upstream's GitHub Actions workflows stay in
the tree for clean rebases but Actions is disabled on the fork.

## Release

```sh
git switch les-sherpas && git pull
git tag v19.4.9-spare.2 && git push origin v19.4.9-spare.2
```

Two workflows build a release, neither waiting on the other's platform:

- `.woodpecker/linux-deb.yaml` runs on a Linux agent with no dependency on any other workflow. It fetches the tag and
  refuses one off `les-sherpas` (`linux-release-tree.sh`, `check-tag.sh`), then gates and builds `omp-linux-x64` and
  `omp-linux-arm64` from the tag's tree (`linux-build.sh`). It packages the debs (`linux-deb.sh`, see "apt"), attaches
  binaries and debs to the tap's `omp-v<version>` release, which it creates, and publishes the debs to apt.
- `.woodpecker/release.yaml` runs after it, in a fresh macOS VM of the Mac VM pool (labels `pool: vm`, `size: large`; as
  the unprivileged user `ci`, no host state). It fetches the tags and refuses a tag off `les-sherpas`, installs
  checksum-pinned bun, gates, and builds and signs darwin-arm64 and darwin-x64 (`scripts/spare/build-release.ts
  --targets darwin-arm64,darwin-x64` into `dist/spare/<version>/` with `SHA256SUMS`). Then
  `scripts/spare/publish-tap.ts` uploads the darwin binaries to that release and writes `Formula/omp.rb` from
  `scripts/spare/omp.rb.template`, taking the Linux sha256 from the release's asset digests. Its `fetch` step runs
  `check-tag.sh` from the pipeline's checkout and its `signing identity` step (`import-signing-identity.sh`) runs before
  the tag's tree is checked out, so a manual run on `les-sherpas` tests the branch's checks on an older tag. That step
  fails unless a scratch binary signed as `sign-darwin.ts` signs verifies with the fork's team.
A darwin build or signing failure therefore never holds back the debs or the apt publish.

Secrets: `source_token` (events tag and manual; a fine-grained PAT with Contents read on `Les-Sherpas/oh-my-pi`, needed
only while the repository is private: a public one is fetched anonymously, `scripts/spare/fetch-auth.sh`) and
`homebrew_tap_token` (event tag; scoped to `Les-Sherpas/homebrew-tap` only, contents
read-write, exposed to the publish step alone). A dry run: Run pipeline with the variable `TAG=v19.4.9-spare.1` (and
`DRY_RUN=1`) builds that tag on both platforms, prints the formula and publishes nothing.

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

On a release tag, `.woodpecker/linux-deb.yaml` builds the Linux binaries itself (see "Release") and `linux-deb.sh`
(`debian:bookworm-slim`) packages them as `omp_<version>_{amd64,arm64}.deb` with pinned nfpm (`scripts/spare/nfpm.yaml`).
A binary already attached to the release by an earlier run is packaged instead of the fresh build. Binaries and debs go
to the tap release `omp-v<version>`. The workflow's next step, `publish to the apt repository`
(`scripts/spare/linux-apt.sh`, twin of Mimic's and Overlord's), takes those debs from the workspace's `dist/`, adds them to
the bucket's `pool/omp/`, rebuilds and signs the indexes, and invalidates CloudFront. It is a step of linux-deb rather than
a workflow of its own because Woodpecker workflows share no files: a dry run attaches nothing, yet still builds and signs
the apt indexes from the very debs a tag would publish. Debs are immutable: a re-run skips an identical deb and fails on
different content. linux-deb uses the GitHub App secrets `gh_app_id` and `gh_app_pem` (organisation level) and, while the
repository is private, `source_token`; its apt step alone `apt_signing_key`, `apt_aws_access_key_id`, `apt_aws_secret_access_key` and
`apt_cloudfront_distribution_id`.

Backfill of a tag released before this existed (or a failed publish): Run pipeline (manual) with `TAG=v19.4.9-spare.2`.
It starts `linux-deb` (builds, or reuses the attached binaries, then publishes to apt) and then `release` (a dry run
that publishes nothing). `DRY_RUN=1` beside `TAG` builds the binaries, the debs and the indexes and uploads nothing. A
manual run without `TAG` does nothing and succeeds.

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
darwin asset that is ad-hoc, signed by another team or identifier, or differs from `SHA256SUMS`. The Woodpecker release
imports the identity from the secrets `macos_signing_p12` (base64 .p12) and `macos_signing_p12_password` into a throwaway
keychain (`import-signing-identity.sh`). By hand on a Mac that holds the identity nothing is needed beyond the build.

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
