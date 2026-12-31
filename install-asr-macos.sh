#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

MODEL_NAME="${1:-small}"
MODEL_DIR="$HOME/.cache/immersive-ai-translate/whisper"
MODEL_FILE="${MODEL_DIR}/ggml-${MODEL_NAME}.bin"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${MODEL_NAME}.bin"

mkdir -p "$MODEL_DIR"

echo "=== 安装本地日语语音识别引擎 (whisper.cpp) ==="
if ! command -v whisper-cli >/dev/null 2>&1; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "[错误] 未找到 Homebrew，请先安装 Homebrew 或手动安装 whisper.cpp。"
    exit 1
  fi
  echo "正在通过 Homebrew 安装 whisper-cpp（Apple Silicon 支持 Metal GPU 加速）..."
  brew install whisper-cpp
else
  echo "✓ 已检测到 whisper-cli: $(command -v whisper-cli)"
fi

if [[ -f "$MODEL_FILE" ]]; then
  echo "✓ 语音模型已存在: $MODEL_FILE"
else
  echo "正在下载 Whisper ${MODEL_NAME} 多语言模型（对日语识别极佳）..."
  echo "来源: $MODEL_URL"
  # Auto-inherit macOS system proxy if HTTPS_PROXY is not set
  if [[ -z "${HTTPS_PROXY:-}${https_proxy:-}" ]] && command -v scutil >/dev/null 2>&1; then
    SYS_PROXY=$(scutil --proxy | awk '/HTTPSEnable/{se=$3} /HTTPSProxy/{sh=$3} /HTTPSPort/{sp=$3} END{if(se==1&&sh&&sp) print "http://"sh":"sp}')
    if [[ -n "$SYS_PROXY" ]]; then
      export HTTPS_PROXY="$SYS_PROXY"
      echo "使用系统代理: $HTTPS_PROXY"
    fi
  fi
  curl -fL --progress-bar "$MODEL_URL" -o "${MODEL_FILE}.part"
  mv "${MODEL_FILE}.part" "$MODEL_FILE"
  echo "✓ 模型下载完成: $MODEL_FILE"
fi

echo ""
echo "全部就绪！现在重启一下插件的本地服务（停止服务 -> 一键启动本地服务），"
echo "即可在任意无字幕日语视频网页点「开启实时语音听译」！(可选更大模型: ./install-asr-macos.sh large-v3-turbo-q5_0)"
