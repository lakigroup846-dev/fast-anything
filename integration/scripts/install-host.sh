#!/usr/bin/env bash
# Install fast-anything and the River Pilot skills for the current Linux user.
set -euo pipefail

NODE_VERSION=${NODE_VERSION:-24.24.0}
PREFIX=${PREFIX:-"$HOME/.local"}
INTEGRATION_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
INSTALL_ROOT="$PREFIX/lib/nodejs"
NODE_DIR="$INSTALL_ROOT/node-v${NODE_VERSION}-linux-x64"

if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
  echo "Required: curl and tar" >&2
  exit 1
fi
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo "This script supports Linux x64 only. Use the official installer for other hosts." >&2
  exit 1
fi

if [[ ! -x "$NODE_DIR/bin/node" ]]; then
  mkdir -p "$INSTALL_ROOT"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fL --retry 2 -o "$tmp/node.tar.xz" \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
  tar -xJf "$tmp/node.tar.xz" -C "$INSTALL_ROOT"
  rm -rf "$tmp"
  trap - EXIT
fi

mkdir -p "$PREFIX/bin"
ln -sfn "$NODE_DIR" "$INSTALL_ROOT/current"
for tool in node npm npx corepack; do
  ln -sfn "$NODE_DIR/bin/$tool" "$PREFIX/bin/$tool"
done
export PATH="$PREFIX/bin:$PATH"

npm install -g --prefix "$PREFIX" @el4cteo/fast-anything@4.5.0

if ! command -v python >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  ln -sfn "$(readlink -f "$(command -v python3)")" "$PREFIX/bin/python"
fi

for skill in fast-anything fast-optimize fast-resources fast-verify; do
  src="$INTEGRATION_DIR/$skill"
  dest="$HOME/.agents/skills/$skill"
  if [[ ! -f "$src/SKILL.md" ]]; then
    echo "Missing skill: $src/SKILL.md" >&2
    exit 1
  fi
  if [[ -e "$dest" && "${REPLACE_SKILLS:-0}" != 1 ]]; then
    echo "Skipped existing $dest (set REPLACE_SKILLS=1 to replace)"
    continue
  fi
  mkdir -p "$HOME/.agents/skills"
  rm -rf "$dest"
  cp -a "$src" "$dest"
  echo "Installed $dest"
done

printf '\nInstalled versions:\n'
node --version
npm --version
fast-anything --version
fast-anything doctor
printf '\nDone. Ensure %s/bin is on PATH.\n' "$PREFIX"
