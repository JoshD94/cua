#!/usr/bin/env bash
set -euo pipefail
out="${1:?usage: build.sh OUT_DIR}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
swiftc -O -o "$out/LaunchFixture" "$here/main.swift"
for mode in quiet activates nowindow reopenactivates; do
  app="$out/CUA Launch Fixture $mode.app"
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS"
  cp "$out/LaunchFixture" "$app/Contents/MacOS/LaunchFixture"
  cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>LaunchFixture</string>
  <key>CFBundleIdentifier</key><string>local.cua.launch-fixture.$mode</string>
  <key>CFBundleName</key><string>CUA Launch Fixture $mode</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSQuitAlwaysKeepsWindows</key><false/>
</dict>
</plist>
PLIST
  codesign -s - "$app" >/dev/null 2>&1
done
rm "$out/LaunchFixture"
echo "built fixtures in $out"
