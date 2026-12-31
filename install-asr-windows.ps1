<#
.SYNOPSIS
  在 Windows 上下载并配置本地日语语音识别引擎 (whisper.cpp + ggml-small.bin)，
  用于无字幕日语视频的实时语音听译。
#>

param(
  [string]$Model = "small"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ModelDir = Join-Path $env:LOCALAPPDATA "immersive-ai-translate\whisper"
New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null

$ModelFile = Join-Path $ModelDir "ggml-${Model}.bin"
$ModelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${Model}.bin"

if (-not (Get-Command whisper-cli -ErrorAction SilentlyContinue) -and -not (Test-Path (Join-Path $ModelDir "whisper-cli.exe"))) {
  Write-Host "正在下载 whisper.cpp Windows 预编译版本..." -ForegroundColor Cyan
  $Release = Invoke-RestMethod "https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest"
  $Asset = $Release.assets | Where-Object { $_.name -match "whisper-bin-x64\.zip$" } | Select-Object -First 1
  if (-not $Asset) {
    Write-Host "[提示] 未自动匹配到预编译包，请手动下载 whisper-cli.exe 放到: $ModelDir" -ForegroundColor Yellow
  } else {
    $ZipPath = Join-Path $ModelDir "whisper-bin.zip"
    Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $ZipPath
    Expand-Archive -Path $ZipPath -DestinationPath $ModelDir -Force
    Remove-Item -Force $ZipPath
    # Move nested whisper-cli.exe & dlls to ModelDir root if needed
    Get-ChildItem -Path $ModelDir -Recurse -Include "whisper-cli.exe", "*.dll" | ForEach-Object {
      $Dest = Join-Path $ModelDir $_.Name
      if ($_.FullName -ne $Dest) { Copy-Item $_.FullName $Dest -Force }
    }
    Write-Host "✓ 已安装 whisper-cli.exe 到 $ModelDir" -ForegroundColor Green
  }
}

if (-not (Test-Path $ModelFile)) {
  Write-Host "正在下载 Whisper ${Model} 模型（支持日语/英语/韩语）..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $ModelUrl -OutFile $ModelFile
  Write-Host "✓ 模型下载完成: $ModelFile" -ForegroundColor Green
} else {
  Write-Host "✓ 语音模型已存在: $ModelFile" -ForegroundColor Green
}

Write-Host ""
Write-Host "安装完成！重启本地翻译服务后即可在插件弹窗开启「实时语音听译」。" -ForegroundColor Green
