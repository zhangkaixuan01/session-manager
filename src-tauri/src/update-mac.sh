# Run after exit. Stage on the destination volume, keeping the old bundle until the new UI responds.
i=0
while kill -0 "$SM_OLD_PID" 2>/dev/null; do
  i=$((i+1))
  [ "$i" -lt 75 ] || exit 1
  sleep 0.2
done
STAGE=$(mktemp -d "$SM_APP.update.XXXXXX") || { open "$SM_DMG"; exit 1; }
MNT="$STAGE/disk"
mkdir "$MNT" || exit 1
fail() {
  printf 'Update %s failed at %s\n' "$SM_VERSION" "$1" >"$STAGE/update.log"
  if [ -d "$STAGE/backup.app" ]; then
    if [ -d "$SM_APP" ]; then mv "$SM_APP" "$STAGE/failed.app" || exit 1; fi
    mv "$STAGE/backup.app" "$SM_APP" || exit 1
    open "$SM_APP"
  fi
  open "$SM_DMG"
  exit 1
}
hdiutil attach -nobrowse -noautoopen -quiet -mountpoint "$MNT" "$SM_DMG" || fail mount
SRC=$(find "$MNT" -maxdepth 1 -name '*.app' -print | head -n 1)
if [ -n "$SRC" ] && ditto "$SRC" "$STAGE/new.app"; then staged=1; fi
hdiutil detach "$MNT" -quiet || hdiutil detach "$MNT" -force -quiet
rmdir "$MNT" 2>/dev/null
[ "$staged" = 1 ] || fail copy
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$STAGE/new.app/Contents/Info.plist")" = "$SM_VERSION" ] || fail version
codesign --verify --deep --strict "$STAGE/new.app" || fail signature
mv "$SM_APP" "$STAGE/backup.app" || fail backup
mv "$STAGE/new.app" "$SM_APP" || fail replace
open -n -W "$SM_APP" --args "--sm-update=$SM_TOKEN" &
launcher=$!
i=0
while [ "$i" -lt 150 ]; do
  if [ "$(cat "$SM_RECEIPT" 2>/dev/null)" = "$SM_VERSION" ]; then
    rm -f "$SM_RECEIPT"
    rm -r "$STAGE/backup.app"
    rmdir "$STAGE"
    exit 0
  fi
  kill -0 "$launcher" 2>/dev/null || fail launch
  i=$((i+1))
  sleep 0.2
done
# A slow but still running app must not be replaced in place. Leave the backup for recovery.
printf 'Update %s waiting for initial window, backup retained\n' "$SM_VERSION" >"$STAGE/update.log"
