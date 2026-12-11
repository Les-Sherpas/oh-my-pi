# Les-Sherpas/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) carrying the patches Overlord needs from omp before
(or instead of) upstreaming them. omp is MIT licensed; `LICENSE` and its copyright lines stay as upstream wrote them,
and every fork build names the fork (`homepage`, `desc`) in its formula.

## Branches, versions, tags

| Thing | Value |
| --- | --- |
| `upstream` | Mirror of can1357 `main`, pushed by `scripts/spare/rebase-onto.sh`. Never commit to it. |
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

`bash scripts/spare/gate.sh`: `bun run check:ts` plus the tests of what the stack changes, then `cargo check`, `go build`/`go vet` and an import of the Rust, Go and Python RPC SDKs (`gate.sh ts|rust|go|python` runs one section). Woodpecker
(`.woodpecker/check.yaml`, ci.sherpas.com) runs it on every pull request; upstream's GitHub Actions workflows stay in
the tree for clean rebases but Actions is disabled on the fork.

## Release

```sh
git switch les-sherpas && git pull
git tag v19.4.9-spare.2 && git push origin v19.4.9-spare.2
```

`.woodpecker/release.yaml` runs in a fresh macOS VM of the Mac VM pool (labels `pool: vm`, `size: large`; as the
unprivileged user `ci`, no host state): fetches the tags and refuses a tag off `les-sherpas` (`check-tag.sh`), installs
checksum-pinned bun, gate, `scripts/spare/build-release.ts` (darwin-arm64, darwin-x64, linux-x64, linux-arm64 into
`dist/spare/<version>/` with `SHA256SUMS`), then `scripts/spare/publish-tap.ts` (binaries to the tap's `omp-v<version>`
release, then `Formula/omp.rb` from `scripts/spare/omp.rb.template`). It needs two Woodpecker repository secrets:
`source_token` (events tag and manual; a fine-grained PAT with Contents read on `Les-Sherpas/oh-my-pi`, which the VM
needs to fetch from the private repository) and `homebrew_tap_token` (event tag; scoped to `Les-Sherpas/homebrew-tap`
only, contents read-write, exposed to the publish step alone). A dry run: Run pipeline with the variable
`TAG=v19.4.9-spare.1` builds that tag and prints the formula without publishing.

By hand on a Mac, same steps: `bun scripts/spare/build-release.ts 19.4.9-spare.2`, then
`HOMEBREW_TAP_TOKEN=$(gh auth token -u <account with tap write>) bun scripts/spare/publish-tap.ts 19.4.9-spare.2`
(`--dry-run` prints the formula only).

Natives: the stack changes no Rust, so a release embeds upstream's published addons
(`@oh-my-pi/pi-natives-<platform>@<upstream>` from npm, integrity-checked, re-stamped with the fork version).
`build-release.ts` refuses a stack that changes `crates/`, `Cargo.toml` or `Cargo.lock`; such a patch must first
teach it to build the natives from source.

## apt (Linux servers)

Servers install the fork from the private apt repository `https://apt.sherpas.com`, suite `omp`, component `main`,
architectures `amd64` and `arm64`, package `omp` (`/usr/bin/omp`), never from upstream. The Debian version is the fork
version as is (`19.4.9-spare.2`): `dpkg` orders it after `19.4.9-spare.1` and before `19.4.10-spare.1`.

On a release tag, two Linux workflows follow `release.yaml` (both `debian:bookworm-slim`): `.woodpecker/linux-deb.yaml`
(`scripts/spare/linux-deb.sh`) takes `omp-linux-x64` and `omp-linux-arm64` from the tap release `omp-v<version>`, checks
each against the sha256 in the tap's `Formula/omp.rb` of that version, builds `omp_<version>_{amd64,arm64}.deb` with
pinned nfpm (`scripts/spare/nfpm.yaml`) and attaches them to the same tap release; `.woodpecker/linux-apt.yaml`
(`scripts/spare/linux-apt.sh`, twin of Mimic's and Overlord's) adds them to the bucket's `pool/omp/`, rebuilds and signs the
indexes and invalidates CloudFront. Debs are immutable: a re-run skips an identical deb and fails on different content. Both
use the GitHub App secrets `gh_app_id` and `gh_app_pem` (organisation level); the second also `apt_signing_key`,
`apt_aws_access_key_id`, `apt_aws_secret_access_key` and `apt_cloudfront_distribution_id`.

Backfill of a tag released before this existed (or a failed publish): Run pipeline (manual) with `TAG=v19.4.9-spare.2`.
It starts `release` as a dry run (builds, publishes nothing), then `linux-deb`, then `linux-apt`. `DRY_RUN=1` beside `TAG`
builds the debs and the indexes and uploads nothing. A manual run without `TAG` does nothing and succeeds.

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

It mirrors upstream `main` to `upstream`, pushes the new tag, and rebases the stack onto it on a
`spare-rebase/<tag>` branch. Resolve conflicts (`git rebase --continue`), then run the steps it prints: gate, archive the
old stack as `spare-archive/<old tag>`, force-push the new stack to `les-sherpas` (the one force push of the routine,
lease-pinned), tag `v19.4.10-spare.1`. Rebase onto the release the stock tap ships (`brew info can1357/tap/omp`), not
upstream `main`.
