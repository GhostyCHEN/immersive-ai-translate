$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$StartupDir = [Environment]::GetFolderPath("Startup")
$VbsPath = Join-Path $StartupDir "ImmersiveAITranslateBridge.vbs"

if (Test-Path $VbsPath) {
  Remove-Item -Force $VbsPath
  Write-Host "已移除 Windows 开机自启项：$VbsPath" -ForegroundColor Green
} else {
  Write-Host "未检测到开机自启项，无需清理。" -ForegroundColor Yellow
}

# 尝试结束正在运行的本地翻译桥接 node 进程
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like "*immersive-ai-translate*server*index.js*" -or $_.CommandLine -like "*server\index.js*" } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "已停止后台服务进程 (PID: $($_.ProcessId))" -ForegroundColor Cyan
  }
