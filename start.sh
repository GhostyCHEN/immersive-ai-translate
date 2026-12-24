#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Ensure common user/homebrew paths are on PATH (useful for launchd / double-click)
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[错误] 未找到 node，请先安装 Node.js (建议 >= 18)。"
  exit 1
fi

AGY_FOUND="$(command -v agy || true)"
if [[ -z "$AGY_FOUND" ]]; then
  echo "[警告] 未在 PATH 中检测到 agy 命令（将尝试回退检测 gemini CLI）。"
fi

echo "使用 Node: $NODE_BIN ($("$NODE_BIN" -v))"
exec "$NODE_BIN" "$SCRIPT_DIR/server/index.js"
