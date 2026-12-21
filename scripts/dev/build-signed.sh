#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
configuration="${1:-release}"
keys="${OCU_SIGNING_KEYCHAIN_DIR:-}"
identity="${OCU_SIGNING_IDENTITY:--}"
signing=(--sign "$identity")
if [ -n "$keys" ]; then
  security unlock-keychain -p "$(cat "$keys/pass")" "$keys/signing.keychain-db"
  signing+=(--keychain "$keys/signing.keychain-db")
fi
swift build -c "$configuration" --product OpenComputerUse
app="dist/Open Computer Use.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$(swift build -c "$configuration" --show-bin-path)/OpenComputerUse" "$app/Contents/MacOS/OpenComputerUse"
work="$(mktemp -d "${TMPDIR:-/tmp}/ocu-icon.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/OpenComputerUse.iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" assets/app-icons/open-computer-use-1024.png --out "$work/OpenComputerUse.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" assets/app-icons/open-computer-use-1024.png --out "$work/OpenComputerUse.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$work/OpenComputerUse.iconset" -o "$app/Contents/Resources/OpenComputerUse.icns"
cp THIRD_PARTY_NOTICES.md "$app/Contents/Resources/"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>OpenComputerUse</string>
  <key>CFBundleIconFile</key><string>OpenComputerUse.icns</string>
  <key>CFBundleIdentifier</key><string>com.ifuryst.opencomputeruse</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Open Computer Use</string>
  <key>CFBundleDisplayName</key><string>Open Computer Use</string>
  <key>OpenComputerUseBuildIdentifier</key><string>$(uuidgen)</string>
  <key>OpenComputerUseAppVariant</key><string>release</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.2.0</string>
  <key>CFBundleVersion</key><string>$(git rev-list --count HEAD 2>/dev/null || echo 1)</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist" >/dev/null
codesign --force "${signing[@]}" --options runtime,library "$app"
codesign --verify --strict "$app"
echo "built $app ($configuration, $(du -sh "$app" | cut -f1))"
