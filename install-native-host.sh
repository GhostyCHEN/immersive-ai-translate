#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_NAME="com.antigravity.immersive_ai_translate"
HOST_BIN="${SCRIPT_DIR}/server/native-host.sh"
FIXED_EXT_ID="bglaflmilcoidedapkgggjefnfklanjn"

chmod +x "$HOST_BIN" "${SCRIPT_DIR}/server/native-host.js" "${SCRIPT_DIR}/server/index.js" "${SCRIPT_DIR}/start.sh"

ORIGINS="\"chrome-extension://${FIXED_EXT_ID}/\""
if [[ -n "${1:-}" ]]; then
  ORIGINS="${ORIGINS}, \"chrome-extension://${1}/\""
fi

MANIFEST_JSON=$(cat <<EOF
{
  "name": "${HOST_NAME}",
  "description": "Immersive AI Translate Local Bridge Launcher",
  "path": "${HOST_BIN}",
  "type": "stdio",
  "allowed_origins": [${ORIGINS}]
}
EOF
)

INSTALLED=0

install_for_dir() {
  local dir="$1"
  local label="$2"
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST_JSON" > "${dir}/${HOST_NAME}.json"
  echo "  ✓ 已注册到 ${label}: ${dir}/${HOST_NAME}.json"
  INSTALLED=$((INSTALLED + 1))
}

echo "正在注册 Chrome Native Messaging Host（一键启动本地翻译服务）..."

if [[ "$(uname -s)" == "Darwin" ]]; then
  # Always register Google Chrome on macOS
  install_for_dir "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" "Google Chrome"

  # Also register other installed Chromium browsers automatically
  for pair in \
    "$HOME/Library/Application Support/Google/Chrome Canary|Chrome Canary" \
    "$HOME/Library/Application Support/Microsoft Edge|Microsoft Edge" \
    "$HOME/Library/Application Support/Arc/User Data|Arc" \
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser|Brave" \
    "$HOME/Library/Application Support/Chromium|Chromium"; do
    base="${pair%%|*}"
    name="${pair##*|}"
    if [[ -d "$base" ]]; then
      install_for_dir "${base}/NativeMessagingHosts" "$name"
    fi
  done
else
  install_for_dir "$HOME/.config/google-chrome/NativeMessagingHosts" "Google Chrome"
  for pair in \
    "$HOME/.config/chromium|Chromium" \
    "$HOME/.config/microsoft-edge|Microsoft Edge" \
    "$HOME/.config/BraveSoftware/Brave-Browser|Brave"; do
    base="${pair%%|*}"
    name="${pair##*|}"
    if [[ -d "$base" ]]; then
      install_for_dir "${base}/NativeMessagingHosts" "$name"
    fi
  done
fi

echo ""
echo "注册完成（共 ${INSTALLED} 个浏览器）！"
echo "现在回到 Chrome 扩展页 (chrome://extensions/) 点一下插件的「刷新」按钮，"
echo "以后在插件弹窗点击「一键启动服务」即可免开终端直接拉起本地服务。"
