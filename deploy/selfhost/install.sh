#!/usr/bin/env bash
# One Brain on a server with nothing but Docker: puts Node there when it is missing, then makes the
# server. Every argument goes to `onebrain server up`, or after `restore` to `onebrain server restore`:
#   ./install.sh --domain brain.example.com --email you@example.com --team "Your team"
#   ./install.sh restore --from s3://bucket --recovery-key key.pem
set -euo pipefail

# From https://nodejs.org/dist/v22.24.0/SHASUMS256.txt. A new version needs its two sums too.
NODE_VERSION=v22.24.0
NODE_SHA256_X64=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
NODE_SHA256_ARM64=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152

fail() {
  echo "error: $*" >&2
  exit 1
}

# The command runs from TypeScript sources, which Node reads by itself from 22.18 on.
node_is_new_enough() {
  command -v node >/dev/null && command -v npx >/dev/null &&
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)'
}

install_node() {
  [ "$(uname -s)" = Linux ] || fail "this installs Node on Linux only. Install Node 22.18 or newer, then run it again."
  local arch sum
  case "$(uname -m)" in
    x86_64) arch=x64 sum=$NODE_SHA256_X64 ;;
    aarch64 | arm64) arch=arm64 sum=$NODE_SHA256_ARM64 ;;
    *) fail "there is no Node for $(uname -m) here. Install Node 22.18 or newer, then run it again." ;;
  esac
  local tool
  for tool in curl tar xz sha256sum; do
    command -v "$tool" >/dev/null || fail "$tool is missing. Install it, then run this again."
  done

  local to=$HOME/.local
  [ "$(id -u)" -ne 0 ] || to=/usr/local
  local name=node-$NODE_VERSION-linux-$arch
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  echo "Installing Node $NODE_VERSION in $to"
  curl -fsSL --retry 3 -o "$work/node.tar.xz" "https://nodejs.org/dist/$NODE_VERSION/$name.tar.xz"
  echo "$sum  $work/node.tar.xz" | sha256sum --check --status ||
    fail "the Node download does not match its checksum. Nothing was installed."
  mkdir -p "$to"
  # Only what runs: the archive's own README and LICENSE do not belong in this folder.
  tar -xJf "$work/node.tar.xz" -C "$to" --strip-components=1 --no-same-owner \
    "$name/bin" "$name/lib" "$name/include" "$name/share"
  # `exec` below ends this script without its trap.
  rm -rf "$work"
  case ":$PATH:" in
    *":$to/bin:"*) ;;
    *) echo "For the commands you run later: export PATH=\"$to/bin:\$PATH\"" ;;
  esac
  export PATH="$to/bin:$PATH"
  hash -r
  node_is_new_enough || fail "Node was installed in $to, but does not run."
}

what=up
if [ "${1-}" = restore ]; then
  what=restore
  shift
fi
node_is_new_enough || install_node
exec npx --yes @useonebrain/cli server "$what" "$@"
