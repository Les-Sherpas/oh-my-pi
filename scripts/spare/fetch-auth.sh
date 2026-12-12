# Sourced (never run) before the release fetches of Les-Sherpas/oh-my-pi: linux-release-tree.sh and release.yaml's
# `fetch` step. A public repository is fetched anonymously, so with SOURCE_TOKEN empty or unset this changes nothing.
# A private one needs SOURCE_TOKEN (secret source_token: a PAT with Contents read on the repository), because the clone
# step's credentials do not reach later steps: it then authenticates every https://github.com/ fetch of the sourcing
# shell through a header git reads from the environment, since an argument would show the token to every process list
# on the host.
if [ -n "${SOURCE_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0="http.https://github.com/.extraheader"
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$SOURCE_TOKEN" | base64 | tr -d '\n')"
  export GIT_CONFIG_VALUE_0
else
  echo "no source_token: fetching anonymously (a private repository refuses this fetch)"
fi
