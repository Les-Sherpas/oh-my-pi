#!/usr/bin/env bash
# Builds omp-linux-x64 and omp-linux-arm64 of the release ./release-tree holds (linux-release-tree.sh wrote it and
# ./release.env) into release-tree/dist/spare/<version>/ with SHA256SUMS, after the fork gate on that tree. Runs on a
# Linux runner (fork-release.yml, job linux), independent of the darwin build: a darwin or signing failure never holds the debs back.
# No secret; no network for git.
set -euo pipefail

. ./release.env
if [ -z "$TAG" ]; then
  echo "no TAG: nothing to build"
  exit 0
fi
cd release-tree
bun install --frozen-lockfile
bash scripts/spare/gate.sh ts
bun scripts/spare/build-release.ts "$VERSION" --targets linux-x64,linux-arm64
cd "dist/spare/$VERSION"
sha256sum --check --strict SHA256SUMS
ls -l omp-linux-x64 omp-linux-arm64
