#!/usr/bin/env bash
# Disables every GitHub Actions workflow of the fork that is not its own: the fork carries upstream's .github/workflows
# unchanged, for clean rebases, and runs only .github/workflows/fork-*.yml (FORK.md, "GitHub Actions"). A disabled
# workflow stays disabled across pushes and rebases, so this is needed once per workflow upstream adds: after a fork sync
# of `main` and after a rebase lands on les-sherpas. Workflows GitHub manages itself (paths outside .github/workflows)
# are left alone.
# Usage: bash scripts/spare/disable-upstream-workflows.sh [owner/repo, default Les-Sherpas/oh-my-pi]
# Needs gh with admin on the repository (GH_TOKEN works). Idempotent: prints each workflow it disables.
set -euo pipefail
repo=${1:-Les-Sherpas/oh-my-pi}
gh api --paginate "repos/$repo/actions/workflows" --jq '.workflows[]
  | select(.state == "active")
  | select(.path | startswith(".github/workflows/"))
  | select(.path | test("^\\.github/workflows/fork-[^/]+\\.ya?ml$") | not)
  | "\(.id)\t\(.path)"' |
  while IFS=$'\t' read -r id path; do
    gh api --silent -X PUT "repos/$repo/actions/workflows/$id/disable"
    echo "disabled $path"
  done
