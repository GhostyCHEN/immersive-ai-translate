<#
.SYNOPSIS
  在 Windows 上注册 Chrome / Edge Native Messaging Host，
  使浏览器插件弹窗支持「一键启动本地翻译服务」。
#>

param(
  [string]$ExtraExtensionId = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HostName = "com.antigravity.immersive_ai_translate"
$HostBat = Join-Path $ScriptDir "server\native-host.bat"
$ManifestPath = Join-Path $ScriptDir "server\${HostName}.win.json"
$FixedExtId = "bglaflmilcoidedapkgggjefnfklanjn"

$AllowedOrigins = @("chrome-extension://${FixedExtId}/")
if ($ExtraExtensionId) {
  $AllowedOrigins += "chrome-extension://${ExtraExtensionId}/"
}

$ManifestObj = [ordered]@{
  name            = $HostName
  description     = "Immersive AI Translate Local Bridge Launcher"
  path            = $HostBat
  type            = "stdio"
  allowed_origins = $AllowedOrigins
}

$ManifestObj | ConvertTo-Json -Depth 4 | Set-Content -Path $ManifestPath -Encoding UTF8

$RegPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

foreach ($RegPath in $RegPaths) {
  if (-not (Test-Path $RegPath)) {
    New-Item -Path $RegPath -Force | Out-Null
  }
  Set-ItemProperty -Path $RegPath -Name "(Default)" -Value $ManifestPath
  Write-Host "  ✓ 已注册到 $RegPath" -ForegroundColor Green
}

Write-Host ""
Write-Host "注册完成！请到 chrome://extensions/ 或 edge://extensions/ 刷新一下插件，" -ForegroundColor Cyan
Write-Host "之后在插件弹窗里点击「一键启动服务」即可自动在后台拉起本地服务。" -ForegroundColor Cyan
