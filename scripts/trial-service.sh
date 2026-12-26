#!/bin/bash
# Build the small service independently of Rust, Vite and application versions.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=$1
cert=$2
host=com.las.session-manager.tauri
flags=()
if [[ -n ${3:-} ]]; then
  [[ $3 =~ ^[A-F0-9-]{36}$ ]] || exit 1
  host="com.las.session-manager.test.$3"
  flags+=("-DSM_TEST_ID=\"$3\"")
fi
[[ $cert =~ ^[A-F0-9]{40}$ ]] || exit 1
id="$host.trial-keychain"
service="$dest/$id.xpc"
mkdir -p "$service/Contents/MacOS"
cat > "$service/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$id</string>
<key>CFBundleExecutable</key><string>TrialKeychain</string>
<key>CFBundleName</key><string>Session Manager Trial Keychain</string>
<key>CFBundlePackageType</key><string>XPC!</string>
<key>CFBundleVersion</key><string>1</string>
<key>XPCService</key><dict>
<key>ServiceType</key><string>Application</string>
<key>JoinExistingSession</key><true/>
</dict>
</dict></plist>
PLIST
/usr/bin/clang -Os -mmacosx-version-min=12.0 -fblocks -Wno-deprecated-declarations \
  -framework Security -framework CoreFoundation "-DSM_CERT=\"$cert\"" \
  ${flags[@]+"${flags[@]}"} src-tauri/trial/service.c -o "$service/Contents/MacOS/TrialKeychain"
/usr/bin/codesign --force --sign "$cert" --options runtime --timestamp=none "$service"
/usr/bin/codesign --verify --strict -R="identifier \"$id\" and certificate leaf = H\"$cert\"" "$service"
