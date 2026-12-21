#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
./scripts/dev/build-signed.sh release
mkdir -p .build/dev
swiftc -O scripts/dev/focus-watch.swift -o .build/dev/focus-watch
backup="$HOME/Library/Caches/open-computer-use/app-backup"
rm -rf "$backup" && mkdir -p "$backup"
ditto "/Applications/Open Computer Use.app" "$backup/Open Computer Use.app"
rm -rf "/Applications/Open Computer Use.app"
ditto "dist/Open Computer Use.app" "/Applications/Open Computer Use.app"
"/Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse" doctor --json
