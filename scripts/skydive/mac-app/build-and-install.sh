#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Applications/Skydive.app"
APP_PLIST="$HOME/Library/LaunchAgents/local.cua.skydive-app.plist"
DAEMON_PLIST="$HOME/Library/LaunchAgents/local.cua.skydive-daemon.plist"
DOMAIN="gui/$(id -u)"
NODE_DIR="$(dirname "$(command -v node || echo /opt/homebrew/bin/node)")"

mkdir -p "$HOME/Applications" "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/cua"

swiftc -O \
  -target arm64-apple-macosx14.2 \
  -framework AppKit \
  -framework ApplicationServices \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework Speech \
  -framework Vision \
  "$SRC_DIR/SkydiveApp.swift" \
  -o "$APP_DIR/Contents/MacOS/Skydive"

cp "$SRC_DIR/Info.plist" "$APP_DIR/Contents/Info.plist"
SIGN_ID="${SKYDIVE_SIGN_ID:-}"
if [ -n "$SIGN_ID" ] && security find-identity -v -p codesigning 2>/dev/null | grep -qF "$SIGN_ID"; then
  codesign --force --sign "$SIGN_ID" --identifier local.cua.skydive "$APP_DIR"
else
  codesign --force --sign - --identifier local.cua.skydive "$APP_DIR"
fi

"$APP_DIR/Contents/MacOS/Skydive" --self-test

cat > "$DAEMON_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>local.cua.skydive-daemon</string>
    <key>ProgramArguments</key>
    <array>
        <string>$HOME/.local/bin/skydive</string>
        <string>daemon</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>$HOME/.local/bin:$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
        <key>HOME</key>
        <string>$HOME</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$HOME/Library/Logs/cua/skydive-daemon.log</string>
    <key>StandardErrorPath</key>
    <string>$HOME/Library/Logs/cua/skydive-daemon.err.log</string>
</dict>
</plist>
EOF

cat > "$APP_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>local.cua.skydive-app</string>
    <key>ProgramArguments</key>
    <array>
        <string>$APP_DIR/Contents/MacOS/Skydive</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>StandardOutPath</key>
    <string>$HOME/Library/Logs/cua/skydive-app.log</string>
    <key>StandardErrorPath</key>
    <string>$HOME/Library/Logs/cua/skydive-app.err.log</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/local.cua.skydive-daemon" 2>/dev/null || true
launchctl bootout "$DOMAIN/local.cua.skydive-app" 2>/dev/null || true
sleep 0.5
launchctl bootstrap "$DOMAIN" "$DAEMON_PLIST"
launchctl bootstrap "$DOMAIN" "$APP_PLIST"
sleep 1.5
pgrep -fl "Skydive|skydive" || true
