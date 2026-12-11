# shellcheck shell=bash
# Source it: puts a pinned, checksummed GitHub CLI on PATH (the agents' images ship without one). No root.
#   . scripts/spare/linux-gh.sh
gh_version=2.106.0
case "$(uname -m)" in
  aarch64 | arm64) gh_arch=arm64; gh_sum=5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67 ;;
  x86_64) gh_arch=amd64; gh_sum=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033 ;;
  *) echo "FATAL: no pinned gh for $(uname -m)" >&2; exit 1 ;;
esac
gh_tools="$(mktemp -d)"
gh_name="gh_${gh_version}_linux_${gh_arch}"
curl -fsSLo "$gh_tools/$gh_name.tar.gz" "https://github.com/cli/cli/releases/download/v${gh_version}/$gh_name.tar.gz"
echo "$gh_sum  $gh_tools/$gh_name.tar.gz" | sha256sum --check --strict
tar -xzf "$gh_tools/$gh_name.tar.gz" -C "$gh_tools"
export PATH="$gh_tools/$gh_name/bin:$PATH"
