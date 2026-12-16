#!/usr/bin/env bash
# The fork's merge gate, run by .github/workflows/fork-check.yml and before every merge or release.
#   ts      TypeScript checks (oxlint, oxfmt, every package's typecheck) and the tests of what the patch stack changes.
#   rust    `cargo check` of the Rust RPC SDK (sdk/rust/omp-rpc), tests included: the stack regenerates its wire.rs, so a
#           hand-written struct literal that misses a new wire field breaks it (E0063).
#   go      `go build` + `go vet` of the Go RPC SDK (sdk/go/omp-rpc).
#   python  import (every module) of the Python RPC SDK (sdk/python/omp-rpc).
# No argument runs every section; arguments run only those (CI runs each in an image that has its toolchain).
# The rest of Rust is untouched by the stack (build-release.ts refuses a stack that changes it): check:rs stays upstream's.
set -euo pipefail
cd "$(dirname "$0")/../.."

gate_ts() {
  if [ ! -f "packages/natives/native/pi_natives.$(bun -e 'console.log(`${process.platform}-${process.arch}`)').node" ]; then
    # Upstream's addon is the one this tree builds only while the stack leaves Rust alone (FORK.md, "Natives").
    upstream="v$(bun -e 'console.log(require("./packages/natives/package.json").version)')"
    git fetch --no-tags origin "refs/tags/$upstream:refs/tags/$upstream" 2>/dev/null || true
    if git diff --quiet "$upstream" HEAD -- crates Cargo.toml Cargo.lock; then
      bun scripts/spare/fetch-natives.ts
    else
      bun --cwd=packages/natives run build
    fi
  fi
  bun run check:ts
  # Hermetic: a fresh HOME, no PI_*/OMP_* state, no credentials, and the PI_TEST_RUNTIME marker upstream's runner sets,
  # so tests never reach the operator's agent dir, MCP servers or daemon when the gate runs inside an omp session.
  bun scripts/hermetic-test-env.ts bun test \
    packages/coding-agent/test/rpc-compatible-primitives.test.ts \
    packages/browser-relay/test/panel-rpc-session.test.ts \
    packages/coding-agent/test/rpc-composer-prediction.test.ts \
    packages/coding-agent/test/rpc-composer-prediction-e2e.test.ts \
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
    packages/coding-agent/test/daemon/shared-group-sockets.test.ts \
    packages/coding-agent/test/daemon/ps-daemon.test.ts \
    scripts/hermetic-test-env.test.ts \
    packages/ai/test/auth-broker-disabled-credentials.test.ts \
    packages/ai/test/auth-broker-local-providers.test.ts \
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

sections=("$@")
[ ${#sections[@]} -gt 0 ] || sections=(ts rust go python)
for section in "${sections[@]}"; do
  case "$section" in
    ts | rust | go | python) "gate_$section" ;;
    *)
      echo "gate.sh: unknown section '$section'; expected ts, rust, go or python" >&2
      exit 2
      ;;
  esac
done
