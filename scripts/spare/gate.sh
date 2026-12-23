#!/usr/bin/env bash
# The fork's merge gate, run by .github/workflows/fork-check.yml and before every merge or release.
#   ts      TypeScript checks (oxlint, oxfmt, every package's typecheck) and the tests of what the patch stack changes.
#   rust    `cargo check` of the Rust RPC SDK (sdk/rust/omp-rpc), tests included: the stack regenerates its wire.rs, so a
#           hand-written struct literal that misses a new wire field breaks it (E0063).
#   go      `go build` + `go vet` of the Go RPC SDK (sdk/go/omp-rpc).
#   python  import (every module) of the Python RPC SDK (sdk/python/omp-rpc).
#   natives the tests of what the stack changes in crates/natives, on the host addon built from this tree (cargo, the
#           nightly of rust-toolchain.toml, cmake): upstream's published addon, which `ts` runs on, lacks those changes.
# No argument runs every section; arguments run only those (CI runs each in an image that has its toolchain).
# check:rs stays upstream's; a release whose stack changes crates/ builds its addons from source (build-release.ts).
set -euo pipefail
cd "$(dirname "$0")/../.."

gate_ts() {
  [ -f "packages/natives/native/pi_natives.$(bun -e 'console.log(`${process.platform}-${process.arch}`)').node" ] \
    || bun scripts/spare/fetch-natives.ts
  bun run check:ts
  # Hermetic: a fresh HOME, no PI_*/OMP_* state, no credentials, and the PI_TEST_RUNTIME marker upstream's runner sets,
  # so tests never reach the operator's agent dir, MCP servers or daemon when the gate runs inside an omp session.
  bun scripts/hermetic-test-env.ts bun test \
    packages/coding-agent/test/rpc-compatible-primitives.test.ts \
    packages/browser-relay/test/panel-rpc-session.test.ts \
    packages/coding-agent/test/rpc-composer-prediction.test.ts \
    packages/coding-agent/test/rpc-composer-prediction-e2e.test.ts \
    packages/coding-agent/test/rpc-owner-review.test.ts \
    packages/coding-agent/test/rpc-owner-review-e2e.test.ts \
    packages/coding-agent/test/rpc-client-session-events.test.ts \
    packages/coding-agent/test/rpc-fork.test.ts \
    packages/coding-agent/test/rpc-input-frame.test.ts \
    packages/ai/test/openai-codex-live-steering.test.ts \
    packages/ai/test/openai-codex-stream.test.ts \
    packages/ai/test/openai-codex-tool-turn-proof.test.ts \
    packages/utils/test/stream.test.ts \
    packages/coding-agent/test/composer-prediction-controller.test.ts \
    packages/coding-agent/test/rpc-wire \
    packages/coding-agent/test/*mcp*.test.ts \
    packages/coding-agent/test/mcp \
    packages/coding-agent/test/mcp-host \
    packages/coding-agent/test/update-cli.test.ts \
    packages/coding-agent/test/plugin-list-schema.test.ts \
    packages/coding-agent/test/system-prompt-sources.test.ts \
    packages/coding-agent/test/system-prompt-at-imports.test.ts \
    packages/coding-agent/test/plugin-marketplace-json.test.ts \
    packages/coding-agent/test/plugin-uninstall-dry-run.test.ts \
    packages/coding-agent/test/task/executor-wall-clock.test.ts \
    packages/coding-agent/test/task/executor-soft-budget.test.ts \
    packages/coding-agent/test/task/executor-yield-loop.test.ts \
    packages/coding-agent/test/task/task-guards.test.ts \
    packages/coding-agent/test/task/spawn-max-runtime.test.ts \
    packages/coding-agent/test/task/structured-subagent.test.ts \
    packages/coding-agent/test/task/restore.test.ts \
    packages/coding-agent/test/tools/wait-structured.test.ts \
    packages/coding-agent/test/tools/proc-service.test.ts \
    packages/ai/test/credential-key-file.test.ts \
    packages/ai/test/credential-key-takeover.test.ts \
    packages/ai/test/credential-key-reader-record.test.ts \
    packages/ai/test/auth-storage-sealed-credentials.test.ts \
    packages/coding-agent/test/secrets-store.test.ts \
    packages/coding-agent/test/agent-dir-shared-group.test.ts \
    packages/coding-agent/test/oauth-discovery.test.ts \
    packages/coding-agent/test/oauth-flow.test.ts \
    packages/ai/test/credential-external-reload.test.ts \
    packages/coding-agent/test/daemon/build.test.ts \
    packages/coding-agent/test/daemon/ps-daemon.test.ts \
    scripts/hermetic-test-env.test.ts \
    packages/ai/test/auth-broker-disabled-credentials.test.ts \
    packages/ai/test/auth-broker-local-providers.test.ts \
    packages/coding-agent/test/auth-gateway-stdio.test.ts \
    scripts/spare/spare.test.ts
}

gate_rust() {
  (cd sdk/rust/omp-rpc && cargo check --locked --all-targets)
}

gate_go() {
  (cd sdk/go/omp-rpc && go build ./... && go vet ./...)
}

gate_python() {
  (cd sdk/python/omp-rpc && PYTHONPATH=src python3 -c 'import omp_rpc')
}

gate_natives() {
  bun --cwd=packages/natives run build
  bun scripts/hermetic-test-env.ts bun test packages/coding-agent/test/daemon/shared-group-sockets.test.ts
}

sections=("$@")
[ ${#sections[@]} -gt 0 ] || sections=(ts rust go python natives)
for section in "${sections[@]}"; do
  case "$section" in
    ts | rust | go | python | natives) "gate_$section" ;;
    *)
      echo "gate.sh: unknown section '$section'; expected ts, rust, go, python or natives" >&2
      exit 2
      ;;
  esac
done
