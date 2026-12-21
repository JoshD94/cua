#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p .build/dev
if [[ ! -x .build/dev/focus-watch || scripts/dev/focus-watch.swift -nt .build/dev/focus-watch ]]; then
  swiftc -O scripts/dev/focus-watch.swift -o .build/dev/focus-watch
fi
H=.build/dev/GateHost.app
if [[ ! -x $H/Contents/MacOS/GateHost || scripts/dev/gate-host.swift -nt $H/Contents/MacOS/GateHost ]]; then
  mkdir -p $H/Contents/MacOS
  swiftc -O scripts/dev/gate-host.swift -o $H/Contents/MacOS/GateHost
  cat > $H/Contents/Info.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.ocu.focus-gate-host</string>
<key>CFBundleName</key><string>OCU Gate Host</string>
<key>CFBundleExecutable</key><string>GateHost</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
  codesign -s - -f $H >/dev/null 2>&1 || true
fi
exec /usr/bin/python3 -I scripts/dev/focus_gate.py "$@"
