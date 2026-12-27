#!/bin/bash
# Exercise the production updater with two actual app bundles on a clean macOS runner.
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true && $(uname -m) == arm64 ]]
[[ $# == 1 && -f "$1" ]]
root=$(mktemp -d "$RUNNER_TEMP/sm-upgrade.XXXXXX")
export SM_DMG="$1" SM_APP="$root/Session Manager.app"
export SM_VERSION SM_TOKEN SM_RECEIPT SM_OLD_PID
SM_VERSION=$(node -p "require('./package.json').version")
SM_TOKEN=$(uuidgen | tr 'A-Z' 'a-z')
updates="${TMPDIR%/}/session-manager/updates"
mkdir -p "$updates" "$root/disk"
SM_RECEIPT="$updates/ready-$SM_TOKEN"

# Pin the previously shipped artifact independently of the current release.
curl --fail --location --retry 3 --max-time 90 --silent --show-error \
  'https://github.com/zhangkaixuan01/session-manager/releases/download/v1.2.2/Session.Manager_1.2.2_aarch64.dmg' \
  -o "$root/previous.dmg"
(cd "$root" && echo '83572f91b83fdcbe89d84e12d928c09cbc0d2c6b6c051a0dfde397ec3fb087f9  previous.dmg' | shasum -a 256 -c -)
hdiutil attach -nobrowse -noautoopen -quiet -mountpoint "$root/disk" "$root/previous.dmg"
ditto "$root/disk/Session Manager.app" "$SM_APP"
hdiutil detach -quiet "$root/disk"
codesign --verify --deep --strict "$SM_APP"
previous=$(uuidgen | tr 'A-Z' 'a-z')
"$SM_APP/Contents/MacOS/session-manager" "--sm-update=$previous" &
SM_OLD_PID=$!
for i in {1..300}; do
  [[ ! -f "$updates/ready-$previous" ]] || break
  kill -0 "$SM_OLD_PID"
  sleep 0.1
done
[[ $(cat "$updates/ready-$previous") == 1.2.2 ]]
echo 'Installed 1.2.2 reached native WebView readiness'
kill "$SM_OLD_PID"
wait "$SM_OLD_PID" || true

# A slow or failed replacement leaves the staging directory in place. Require
# successful consumption of the real new WebView receipt and removal of backup.
sh src-tauri/src/update-mac.sh
[[ ! -f "$SM_RECEIPT" ]]
[[ -z $(find "$root" -maxdepth 1 -name '*.update.*' -print) ]]
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$SM_APP/Contents/Info.plist") == "$SM_VERSION" ]]
codesign --verify --deep --strict "$SM_APP"
echo "Verified installed 1.2.2 to $SM_VERSION upgrade with real launch and readiness"
