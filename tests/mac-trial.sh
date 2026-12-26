#!/bin/bash
# Explicit local test using a unique service, never the bot profile.
set -euo pipefail
cd "$(dirname "$0")/.."
cert=$(cat "$HOME/Library/Application Support/com.las.session-manager.tauri/trial-signing.sha1")
token=$(uuidgen)
host="com.las.session-manager.test.$token"
work=$(mktemp -d)
cleanup() {
  if [[ -n ${created:-} ]]; then "$writer" 3; fi
  python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$work"
}
trap cleanup EXIT
cat > "$work/main.c" <<'C'
#include <stdio.h>
#include <stdlib.h>
#include "bridge.h"
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    int op = atoi(argv[1]);
    unsigned char buf[32] = {0};
    if (op == SAVE) buf[0] = 42;
    size_t size = sizeof(buf);
    int result = sm_profile(op, buf, &size);
    printf("build %d, action %d, result %d\n", BUILD, op, result);
    return result || (op == LOAD && (size != sizeof(buf) || buf[0] != 42));
}
C
hash() { /usr/bin/codesign -d -vvv "$1" 2>&1 | sed -n 's/^CDHash=//p'; }
for build in 1 2; do
  app="$work/$build.app"
  services="$app/Contents/XPCServices"
  mkdir -p "$app/Contents/MacOS"
  bash scripts/trial-service.sh "$services" "$cert" "$token"
  helper=$(hash "$services/$host.trial-keychain.xpc")
  [[ $helper =~ ^[a-f0-9]{40}$ ]]
  cat > "$app/Contents/Info.plist" <<PLIST
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$host</string>
<key>CFBundleExecutable</key><string>host</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
  exe="$app/Contents/MacOS/host"
  /usr/bin/clang -fblocks -mmacosx-version-min=12.0 -I src-tauri/trial \
    -DBUILD=$build "-DSM_TEST_ID=\"$token\"" "-DSM_SERVICE_HASH=\"$helper\"" \
    "$work/main.c" src-tauri/trial/client.c -o "$exe"
  /usr/bin/codesign --force --sign "$cert" --options runtime --timestamp=none "$app"
  current=$(hash "$app")
  echo "App $current, XPC $helper"
  if [[ $build == 1 ]]; then
    original=$current
    approved=$helper
    writer=$exe
  else
    [[ $original != "$current" && $approved == "$helper" ]]
  fi
done
"$writer" 2
created=1
"$exe" 1
"$exe" 2
"$exe" 3
unset created
"$writer" 2
created=1
# The service rejects a different signer even with the expected app ID.
/usr/bin/codesign --force --sign - --options runtime "$app"
if "$exe" 1; then exit 1; fi
# The signed host also refuses a substituted service with the same identifier.
/usr/bin/codesign --force --sign - --options runtime "$services/$host.trial-keychain.xpc"
/usr/bin/codesign --force --sign "$cert" --options runtime --timestamp=none "$app"
if "$exe" 2; then exit 1; fi
"$writer" 3
unset created
echo "Cross-build access and mutual signature checks passed."
