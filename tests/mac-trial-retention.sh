#!/bin/bash
# Disposable, ad-hoc signed fixtures. No login keychain or local trial required.
set -euo pipefail
cd "$(dirname "$0")/.."
sandbox=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; fi
  rm -rf -- "$sandbox"
}
trap cleanup EXIT
root="$sandbox/src-tauri/target/trials"
mkdir -p "$sandbox/scripts" "$root"
cp scripts/prune-mac-trials.sh "$sandbox/scripts/"
prune() {
  bash "$sandbox/scripts/prune-mac-trials.sh" "$1" 'identifier "local.test.prune"'
}
product='Session Manager Trial.app'
fixture="$sandbox/$product"
mkdir -p "$fixture/Contents/MacOS"
/usr/bin/clang -x c -o "$fixture/Contents/MacOS/session-manager" - <<'C'
#include <unistd.h>
int main(void) { sleep(60); return 0; }
C
cat > "$fixture/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.test.prune</string>
<key>CFBundleExecutable</key><string>session-manager</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - "$fixture"

old=20250301-120000
busy=20250302-120000
new=20250303-120000
future=20250304-120000
other=20250302-120001
for stamp in "$old" "$busy" "$new" "$future" "$other" notes; do
  mkdir "$root/$stamp"
  ditto "$fixture" "$root/$stamp/$product"
done
ln -s "$sandbox" "$root/20250227-120000"
mkdir "$root/20250226-120000"
ln -s "$fixture" "$root/20250226-120000/$product"
/usr/bin/codesign --force --sign - --identifier local.test.other "$root/$other/$product"
if prune "$other"; then exit 1; fi
[[ -d "$root/$old/$product" ]] || exit 1

"$root/$busy/$product/Contents/MacOS/session-manager" &
pid=$!
sleep 0.2
kill -0 "$pid"
prune "$new"
[[ ! -e "$root/$old" && -d "$root/$busy/$product" && -d "$root/$new/$product" ]] || exit 1
[[ -d "$root/$other/$product" && -d "$root/$future/$product" && -d "$root/notes/$product" ]] || exit 1
[[ -d "$fixture" && -L "$root/20250226-120000/$product" && -L "$root/20250227-120000" ]] || exit 1
sleep 1
kill "$pid"
wait "$pid" 2>/dev/null || true
unset pid
for i in {1..25}; do
  [[ -d "$root/$busy" ]] || break
  sleep 1
done
[[ ! -e "$root/$busy" && -d "$root/$new/$product" ]] || exit 1
echo "Trial retention checks passed."
