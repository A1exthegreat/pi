#!/bin/bash
set -e

# 用 WSL bun 编译，产出 dist/pi
export PATH="$HOME/.bun/bin:$PATH"

echo "Building Linux binary..."
cd ~/pi-mono/packages/coding-agent
npm run build:binary

echo "Done. Linux binary at dist/pi"