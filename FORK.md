# spare-cycles/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) carrying the patches Overlord needs from omp before
(or instead of) upstreaming them. omp is MIT licensed; `LICENSE` and its copyright lines stay as upstream wrote them,
and every fork build names the fork (`homepage`, `desc`) in its formula.

## Branches, versions, tags

| Thing | Value |
| --- | --- |
| `upstream` | Mirror of can1357 `main`, pushed by `scripts/spare/rebase-onto.sh`. Never commit to it. |
| `spare-cycles` | Default branch: the upstream release tag the installed omp runs (`v19.4.9`) plus the patch stack, one commit per merged pull request. Pull requests target it. |
| Version | `<upstream>-spare.<n>`, e.g. `19.4.9-spare.1`; `<n>` restarts at 1 on each upstream release. The branch keeps upstream's `version` fields: a release stamps the fork version at build time (`scripts/spare/version.ts`). |
| Release tag | `v<upstream>-spare.<n>` on a `spare-cycles` commit. Pushing it builds and publishes the release. |
| Patches | `git log v19.4.9..origin/spare-cycles` (the upstream tag the stack sits on). |

A fork build (`PI_FORK=spare-cycles`, defined at compile time) never updates itself to a stock release: `omp update`
refuses and names the tap, and the startup check and auto-updater stand down (`packages/coding-agent/src/fork.ts`).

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

`bash scripts/spare/gate.sh`: `bun run check:ts` plus the tests of what the stack changes. Woodpecker
(`.woodpecker/check.yaml`, ci.sherpas.com) runs it on every pull request; upstream's GitHub Actions workflows stay in
the tree for clean rebases but Actions is disabled on the fork.

## Release

```sh
git switch spare-cycles && git pull
git tag v19.4.9-spare.2 && git push origin v19.4.9-spare.2
```

`.woodpecker/release.yaml` runs in a fresh macOS VM of the Mac VM pool (labels `pool: vm`, `size: large`; as the
unprivileged user `ci`, no host state): fetches the tags and refuses a tag off `spare-cycles` (`check-tag.sh`), installs
checksum-pinned bun, gate, `scripts/spare/build-release.ts` (darwin-arm64, darwin-x64, linux-x64, linux-arm64 into
`dist/spare/<version>/` with `SHA256SUMS`), then `scripts/spare/publish-tap.ts` (binaries to the tap's `omp-v<version>`
release, then `Formula/omp.rb` from `scripts/spare/omp.rb.template`). It needs two Woodpecker repository secrets:
`source_token` (events tag and manual; a fine-grained PAT with Contents read on `spare-cycles/oh-my-pi`, which the VM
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

## Moving to a new upstream release

```sh
bash scripts/spare/rebase-onto.sh v19.4.10
```

It mirrors upstream `main` to `upstream`, pushes the new tag, and rebases the stack onto it on a
`spare-rebase/<tag>` branch. Resolve conflicts (`git rebase --continue`), then run the steps it prints: gate, archive the
old stack as `spare-archive/<old tag>`, force-push the new stack to `spare-cycles` (the one force push of the routine,
lease-pinned), tag `v19.4.10-spare.1`. Rebase onto the release the stock tap ships (`brew info can1357/tap/omp`), not
upstream `main`.
