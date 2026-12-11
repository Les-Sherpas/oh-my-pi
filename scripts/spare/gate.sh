#!/usr/bin/env bash
# The fork's merge gate, run by .woodpecker/check.yaml and before every merge or release: TypeScript checks (oxlint,
# oxfmt, every package's typecheck) and the tests of what the patch stack changes. Rust is untouched by the stack
# (build-release.ts refuses a stack that changes it), so check:rs stays upstream's concern.
set -euo pipefail
cd "$(dirname "$0")/../.."

[ -f "packages/natives/native/pi_natives.$(bun -e 'console.log(`${process.platform}-${process.arch}`)').node" ] \
  || bun scripts/spare/fetch-natives.ts
bun run check:ts
bun test \
  packages/coding-agent/test/rpc-composer-prediction.test.ts \
  packages/coding-agent/test/rpc-composer-prediction-e2e.test.ts \
  packages/coding-agent/test/composer-prediction-controller.test.ts \
  packages/coding-agent/test/rpc-wire \
  packages/coding-agent/test/rpc-mcp.test.ts \
  packages/coding-agent/test/rpc-mcp-wire.test.ts \
  packages/coding-agent/test/mcp-command-reauth-acp.test.ts \
  packages/coding-agent/test/update-cli.test.ts \
  packages/coding-agent/test/stt-cli.test.ts \
  packages/coding-agent/test/stt-hub-download.test.ts \
  packages/coding-agent/test/stt-wav.test.ts \
  packages/ai/test/auth-storage-sealed-credentials.test.ts \
  packages/coding-agent/test/mcp-sealed-credential.test.ts \
  packages/coding-agent/test/mcp-manager-oauth-refresh.test.ts \
  scripts/spare/spare.test.ts
