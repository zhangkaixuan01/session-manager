#!/bin/bash
# Called after mac-trial.sh has signed and published a replacement.
set -euo pipefail
export LC_ALL=C
cd -P "$(dirname "$0")/.."
root="$PWD/src-tauri/target/trials"
cd -P "$root"
[[ $PWD == "$root" ]] || exit 1
latest=${1:?missing build timestamp}
requirement=${2:?missing signing requirement}
product='Session Manager Trial.app'
timestamp='^[0-9]{8}-[0-9]{6}$'

verified() {
  # codesign treats a path beginning with a number as a process ID.
  local app="./$1/$product"
  [[ $1 =~ $timestamp && ! -L $1 && -d $app && ! -L $app &&
     -x $app/Contents/MacOS/session-manager ]] &&
    /usr/bin/codesign --verify --strict --deep -R="$requirement" "$app" 2>/dev/null
}

retire() {
  local stamp=$1 app="./$1/$product" files status=0
  verified "$stamp" || return 0
  # macOS lsof can return 1 even when some files in the bundle are open.
  files=$(/usr/sbin/lsof -nP -Fp +D "$app" 2>&1) || status=$?
  if [[ $files =~ ^p[0-9]+ ]]; then
    # A running host or its keychain service still needs the old bundle.
    # +r stops when the last open file closes. Never block the new build.
    if [[ $2 == defer ]]; then
      echo "旧试用包仍在使用，退出后清理 $stamp"
      (
        trap '' HUP
        /usr/sbin/lsof -nP +r 15 +D "$app" || true
        verified "$latest" && retire "$stamp" recheck
      ) </dev/null >/dev/null 2>&1 &
    fi
  elif [[ $status == 1 && -z $files ]]; then
    # Only an empty no-match is safe. Keep unrelated files in the directory.
    rm -rf -- "$app"
    rmdir "$stamp" 2>/dev/null || true
  else
    echo "无法确认试用包是否在用，已保留 $stamp" >&2
  fi
}

verified "$latest" || exit 1
for stamp in *; do
  [[ $stamp =~ $timestamp && $stamp < $latest ]] || continue
  retire "$stamp" defer
done
