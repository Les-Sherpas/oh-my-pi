#!/usr/bin/env bash
# Waits until fork-release.yml's linux job of the push of tag $1 (commit $2) has attached the debs, i.e. ended in
# success: exit 0. Exit 1 at once when that job ends otherwise (failure, cancelled, skipped...), and after
# DEB_WAIT_MINUTES when it is still queued or running, each with the run's link and what to do. linux-apt.sh calls it.
# Les-Sherpas/oh-my-pi is public: its Actions API is read without a token (GitHub allows 60 such requests an hour per
# address), every POLL_SECONDS (120). A read that fails (rate limit, network) counts as not finished yet.
# The linux job takes ~10 min when the natives are fetched and ~50 min when the stack changes Rust and they build from
# source, plus any wait for a runner: a fixed wait shorter than that missed the publish of v19.6.0-spare.2 and
# v19.7.0-spare.2 (40 min).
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
  curl -fsS "$actions/workflows/fork-release.yml/runs?event=push&head_sha=$sha&per_page=20" 2>/dev/null \
    | jq -r --arg tag "$tag" '[.workflow_runs[] | select(.head_branch == $tag)] | max_by(.run_number) | .id // empty' \
    || true
}
# "<status> <conclusion>" of the run's linux job, latest attempt; empty when it cannot be read.
linux_job() {
  curl -fsS "$actions/runs/$1/jobs?per_page=100" 2>/dev/null \
    | jq -r '.jobs[] | select(.name == "linux") | .status + " " + (.conclusion // "none")' \
    || true
}

deadline=$((SECONDS + 60 * wait_minutes))
run="" state=""
while :; do
  [ -n "$run" ] || run=$(find_run)
  [ -z "$run" ] || state=$(linux_job "$run")
  where="https://github.com/Les-Sherpas/oh-my-pi/actions/runs/${run:-?}"
  seen=${state:-not readable}
  [ -n "$run" ] || seen="without a run yet"
  status="" conclusion=""
  read -r status conclusion <<<"$state" || true
  if [ "$status" = completed ]; then
    if [ "$conclusion" = success ]; then
      echo "fork-release.yml's linux job attached the debs: $where"
      exit 0
    fi
    echo "FATAL: fork-release.yml's linux job for $tag ended $conclusion, so $tag has no debs: $where." \
      "Re-run that job (or backfill: fork-release.yml TAG=$tag DRY_RUN=false), then restart this tag pipeline" >&2
    exit 1
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "FATAL: after $wait_minutes min fork-release.yml's linux job for $tag is $seen ($where)." \
      "Once it has succeeded, restart this tag pipeline" >&2
    exit 1
  fi
  echo "waiting for fork-release.yml's linux job for $tag: $seen"
  sleep "$poll_seconds"
done
