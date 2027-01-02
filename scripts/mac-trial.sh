#!/bin/bash
# Local macOS trials only. Never rotate an identity or fall back to ad-hoc signing.
set -euo pipefail
cd "$(dirname "$0")/.."
name='Session Manager Local Trial'
bundle_id='com.las.session-manager.tauri'
keychain="$HOME/Library/Keychains/login.keychain-db"
pin="$HOME/Library/Application Support/$bundle_id/trial-signing.sha1"
fail() { echo "$*" >&2; exit 1; }

create_identity() (
  umask 077
  work=$(mktemp -d)
  trap 'if [[ -f "$work/import" ]]; then unlink "$work/import"; fi; rmdir "$work"' EXIT
  /usr/bin/clang -fobjc-arc -Wno-deprecated-declarations -framework Security -framework Foundation \
    scripts/import-trial-identity.m -o "$work/import"
  # Pipe the key directly to Security.framework. Only the public fingerprint is saved in a file.
  /usr/bin/openssl req -newkey rsa:3072 -nodes -x509 -sha256 -days 3650 \
    -keyout /dev/stdout -config /dev/stdin <<CONFIG | "$work/import" "$keychain"
[req]
prompt=no
distinguished_name=dn
x509_extensions=usage
[dn]
CN=$name
[usage]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
subjectKeyIdentifier=hash
CONFIG
)

[[ $(uname -s) == Darwin && -f "$keychain" ]] || fail "需要 macOS 登录钥匙串。"
[[ $# == 1 && ( $1 == setup || $1 == build ) ]] || fail "用法: bash scripts/mac-trial.sh setup|build"
if [[ ! -f "$pin" ]]; then
  [[ $1 == setup ]] || fail "尚未配置本机签名。请先运行 pnpm setup:mac:trial。"
  if ! /usr/bin/security find-certificate -c "$name" "$keychain" >/dev/null 2>&1; then
    create_identity
  fi
  # Match the full common name, and fail on duplicate or missing identities.
  fingerprint=$(/usr/bin/security find-identity -p codesigning "$keychain" |
    awk -F'"' -v name="$name" '$2 == name {split($1, fields, " "); print fields[2]}' | sort -u)
  [[ $fingerprint =~ ^[A-F0-9]{40}$ ]] || fail "请在登录钥匙串中核对同名签名身份。"
  (umask 077; mkdir -p "$(dirname "$pin")"; set -C; printf '%s\n' "$fingerprint" > "$pin")
fi

fingerprint=$(cat "$pin")
[[ $fingerprint =~ ^[A-F0-9]{40}$ ]] || fail "试用签名指纹无效，请检查 $pin"
/usr/bin/security find-identity -p codesigning "$keychain" | grep -F "$fingerprint \"$name\"" >/dev/null ||
  fail "未找到原有试用签名，请检查登录钥匙串。不会生成新证书。"
echo "试用签名 $name ($fingerprint)"
[[ $1 == build ]] || exit 0

# Do not import distribution certificates or send a local build for notarization.
unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY
export CARGO_TARGET_DIR="$PWD/src-tauri/target"
product='Session Manager Trial'
app="$CARGO_TARGET_DIR/release/bundle/macos/$product.app"
# Keep the same XPC binary across app updates, even after a compiler update.
# Rebuild only if its own sources or signing identity change.
revision=$(shasum -a 256 src-tauri/trial/{service.c,bridge.h} scripts/trial-service.sh | shasum -a 256 | awk '{print $1}')
cache="$(dirname "$pin")/trial-services/$fingerprint/$revision"
service="$cache/$bundle_id.trial-keychain.xpc"
if [[ ! -d "$service" ]]; then
  mkdir -p "$cache"
  staging=$(mktemp -d "$cache/.build.XXXXXX")
  bash scripts/trial-service.sh "$staging" "$fingerprint"
  mv "$staging/$bundle_id.trial-keychain.xpc" "$service"
  rmdir "$staging"
fi
/usr/bin/codesign --verify --strict -R="identifier \"$bundle_id.trial-keychain\" and certificate leaf = H\"$fingerprint\"" "$service"
SM_TRIAL_SERVICE_HASH=$(/usr/bin/codesign -d -vvv "$service" 2>&1 | sed -n 's/^CDHash=//p')
[[ $SM_TRIAL_SERVICE_HASH =~ ^[a-f0-9]{40}$ ]] || fail "无法核对试用版钥匙串组件。"
export SM_TRIAL_SERVICE_HASH
config="{\"productName\":\"$product\",\"bundle\":{\"macOS\":{\"minimumSystemVersion\":\"12.0\"}}}"
pnpm exec tauri build --features trial-keychain --bundles app --no-sign --config "$config"

# The host pins the exact service code via the hash above. Sign inside out.
mkdir -p "$app/Contents/XPCServices"
ditto "$service" "$app/Contents/XPCServices/$bundle_id.trial-keychain.xpc"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $(date +%s)" "$app/Contents/Info.plist"
for target in "$app/Contents/MacOS/check-scan" "$app"; do
  /usr/bin/codesign --force --sign "$fingerprint" --options runtime --timestamp=none "$target"
done

# The signature must still identify this app after the executable changes.
requirement="identifier \"$bundle_id\" and certificate leaf = H\"$(echo "$fingerprint" | tr A-F a-f)\""
/usr/bin/codesign --verify --strict --deep -R="$requirement" "$app"
/usr/bin/codesign -d -r- "$app" 2>&1 | grep -Fx "designated => $requirement" >/dev/null ||
  fail "试用版签名要求不匹配，停止打包。"

# Publish the verified app before retiring any previous build.
mkdir -p "$CARGO_TARGET_DIR/trials"
dest="$CARGO_TARGET_DIR/trials/$(date +%Y%m%d-%H%M%S)"
mkdir "$dest"
mv "$app" "$dest/"
bash scripts/prune-mac-trials.sh "${dest##*/}" "$requirement" ||
  echo "无法安全清理旧试用包，已保留。" >&2
echo "本地试用包 $dest/$product.app"
