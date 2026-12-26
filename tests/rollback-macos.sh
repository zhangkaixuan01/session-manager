#!/bin/sh
# Exercise staging and rollback in an isolated copy. Only intercept LaunchServices.
set -eu
dmg=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
test -f "$dmg"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export SM_APP="$root/Session Manager.app" SM_DMG="$dmg"
export SM_TOKEN=test SM_VERSION="$(node -p "require('./package.json').version")"
export SM_RECEIPT="$root/receipt" SM_OLD_PID=999999
mkdir "$root/bin" "$SM_APP"
echo previous >"$SM_APP/sentinel"
cat > "$root/bin/open" <<'MOCK'
#!/bin/sh
if [ "$1" = "-n" ]; then
  test -x "$SM_APP/Contents/MacOS/session-manager" || exit 2
  echo started >"$SM_RECEIPT.started"
  if [ "$MODE" = "success" ]; then printf '%s' "$SM_VERSION" >"$SM_RECEIPT"; sleep 1; fi
fi
MOCK
chmod +x "$root/bin/open"
export PATH="$root/bin:$PATH"
if MODE=failure sh src-tauri/src/update-mac.sh; then exit 1; fi
test -f "$SM_RECEIPT.started"
test -f "$SM_APP/sentinel"
test -x "$SM_APP".update.*/failed.app/Contents/MacOS/session-manager
echo 'Restored original bundle after early exit'
MODE=success sh src-tauri/src/update-mac.sh
test -x "$SM_APP/Contents/MacOS/session-manager"
test ! -f "$SM_RECEIPT"
echo 'Bundle replacement and readiness confirmation OK'
