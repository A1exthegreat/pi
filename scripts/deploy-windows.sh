#!/bin/bash
set -e

# 用 Windows bun 编译，产出 dist/pi.exe
export PATH="/mnt/c/Users/37310/AppData/Roaming/npm:$PATH"

echo "Building Windows binary..."
cd ~/pi-mono/packages/coding-agent
npm run build:binary

echo "Copying to Windows..."
rsync -av --inplace --no-perms --exclude='/pi' dist/ /mnt/c/Users/37310/pi-dist/

echo "Done. Windows binary at /mnt/c/Users/37310/pi-dist/pi.exe"