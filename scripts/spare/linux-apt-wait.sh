#!/usr/bin/env bash
# Follows the exact tag ($1) and commit ($2) push's publish-linux job in fork-release.yml. It exits 0 on success
# and 1 on any other conclusion or after DEB_WAIT_MINUTES, with the run link when available. The caller still
# requires release-sha256.json and both matching debs after success.
# Les-Sherpas/oh-my-pi is public: its Actions API is read without a token (60 requests an hour per IP), every
# POLL_SECONDS (120 by default). A failed read (rate limit, network) counts as not finished yet.
set -euo pipefail

tag=${1:?usage: linux-apt-wait.sh TAG COMMIT_SHA}
sha=${2:?usage: linux-apt-wait.sh TAG COMMIT_SHA}
wait_minutes=${DEB_WAIT_MINUTES:?DEB_WAIT_MINUTES is empty}
case $wait_minutes in
  *[!0-9]*) echo "FATAL: DEB_WAIT_MINUTES=$wait_minutes is no number of minutes" >&2; exit 1 ;;
esac
poll_seconds=${POLL_SECONDS:-120}
actions=https://api.github.com/repos/Les-Sherpas/oh-my-pi/actions

# The newest fork-release.yml run of this tag's push; empty while GitHub has none or cannot be read.
find_run() {
  curl --max-time 10 -fsS "$actions/workflows/fork-release.yml/runs?event=push&head_sha=$sha&per_page=20" 2>/dev/null \
    | jq -r --arg tag "$tag" --arg sha "$sha" '
        [.workflow_runs[] | select(.event == "push" and .head_branch == $tag and .head_sha == $sha)]
        | max_by(.run_number) | .id // empty' \
    || true
}
# "<status> <conclusion>" of the run's publish-linux job, latest attempt; empty when it cannot be read.
publish_job() {
  curl --max-time 10 -fsS "$actions/runs/$1/jobs?per_page=100" 2>/dev/null \
    | jq -r '.jobs[] | select(.name == "publish-linux") | .status + " " + (.conclusion // "none")' \
    || true
}

deadline=$((SECONDS + 60 * 10#$wait_minutes))
run="" state=""
while :; do
  [ -n "$run" ] || run=$(find_run)
  [ -z "$run" ] || state=$(publish_job "$run")
  where="https://github.com/Les-Sherpas/oh-my-pi/actions/runs/${run:-?}"
  seen=${state:-not readable}
  [ -n "$run" ] || seen="without a run yet"
  status="" conclusion=""
  read -r status conclusion <<<"$state" || true
  if [ "$status" = completed ]; then
    if [ "$conclusion" = success ]; then
      echo "fork-release.yml's publish-linux job succeeded: $where"
      exit 0
    fi
    echo "FATAL: fork-release.yml's publish-linux job for $tag ended $conclusion: $where." \
      "Re-run that job (or backfill: fork-release.yml TAG=$tag DRY_RUN=false), then restart this tag pipeline" >&2
    exit 1
  fi
  remaining=$((deadline - SECONDS))
  if [ "$remaining" -le 0 ]; then
    echo "FATAL: after $wait_minutes min fork-release.yml's publish-linux job for $tag is $seen ($where)." \
      "Once it has succeeded, restart this tag pipeline" >&2
    exit 1
  fi
  echo "waiting for fork-release.yml's publish-linux job for $tag: $seen"
  sleep "$((poll_seconds < remaining ? poll_seconds : remaining))"
done
