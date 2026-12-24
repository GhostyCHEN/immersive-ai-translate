<#
.SYNOPSIS
  在 Windows 上安装静默开机自启任务（登录时后台启动本地翻译服务，无黑框弹窗）。
#>

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerJs = Join-Path $ScriptDir "server\index.js"
$StartupDir = [Environment]::GetFolderPath("Startup")
$VbsPath = Join-Path $StartupDir "ImmersiveAITranslateBridge.vbs"

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Host "[错误] 未找到 node.exe，请先安装 Node.js (>= 18)。" -ForegroundColor Red
  exit 1
}

$NodeExe = $NodeCmd.Source
$VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$($ScriptDir.Replace('"', '""'))"
WshShell.Run """$($NodeExe.Replace('"', '""'))"" ""$($ServerJs.Replace('"', '""'))""", 0, False
"@

Set-Content -Path $VbsPath -Value $VbsContent -Encoding ASCII

# 立即后台启动一次
Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsPath`"" -WindowStyle Hidden

Write-Host "已配置 Windows 静默开机自启并立即在后台启动服务！" -ForegroundColor Green
Write-Host "启动项文件：$VbsPath"
Write-Host "验证地址：http://127.0.0.1:17865/health"
Write-Host "如需取消自启，请运行：.\uninstall-startup-windows.ps1"
