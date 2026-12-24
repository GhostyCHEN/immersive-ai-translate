$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExtraPaths = @(
  (Join-Path $env:USERPROFILE ".local\bin"),
  (Join-Path $env:LOCALAPPDATA "Programs\Antigravity"),
  (Join-Path $env:LOCALAPPDATA "Antigravity\bin"),
  (Join-Path $env:APPDATA "npm")
)
$env:PATH = (($ExtraPaths | Where-Object { $_ -and (Test-Path $_) }) + $env:PATH) -join ";"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Host "[错误] 未检测到 Node.js，请先安装 Node.js (>= 18): https://nodejs.org/" -ForegroundColor Red
  exit 1
}

Write-Host "使用 Node.js: $($NodeCmd.Source) ($(& $NodeCmd.Source -v))" -ForegroundColor Cyan
& $NodeCmd.Source (Join-Path $ScriptDir "server\index.js")
