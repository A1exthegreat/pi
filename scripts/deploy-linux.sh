#!/bin/bash
set -e

# 用 WSL bun 编译，产出 dist/pi
export PATH="$HOME/.bun/bin:$PATH"

echo "Building Linux binary..."
cd ~/pi-mono/packages/coding-agent
npm run build:binary

cp dist/pi "$HOME/pi"
echo "Done. Linux binary at $HOME/pi"

# Update .bashrc: point PATH to $HOME/pi instead of the repo dist/
BASHRC="$HOME/.bashrc"
OLD_PATH_LINE='if [ -d "$HOME/pi-mono/packages/coding-agent/dist" ]; then'
NEW_PATH_LINE='if [ -x "$HOME/pi" ]; then'
OLD_EXPORT_LINE='export PATH="$HOME/pi-mono/packages/coding-agent/dist:$PATH"'
NEW_EXPORT_LINE='export PATH="$HOME:$PATH"'

if grep -qF "$OLD_PATH_LINE" "$BASHRC"; then
  sed -i "s|$OLD_PATH_LINE|$NEW_PATH_LINE|" "$BASHRC"
  sed -i "s|$OLD_EXPORT_LINE|$NEW_EXPORT_LINE|" "$BASHRC"
  echo "Updated $BASHRC: pi PATH now points to $HOME/pi"
else
  echo "Warning: .bashrc pi PATH entry not found (may already be updated)"
fi
