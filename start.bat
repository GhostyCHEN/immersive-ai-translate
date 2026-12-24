@echo off
chcp 65001 >nul
setlocal

title Immersive AI Translate - Local Bridge Server

set "SCRIPT_DIR=%~dp0"
set "PATH=%USERPROFILE%\.local\bin;%LOCALAPPDATA%\Programs\Antigravity;%LOCALAPPDATA%\Antigravity\bin;%APPDATA%\npm;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js ^(建议 18 及以上版本^)：
  echo        https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
echo 使用 Node.js: %NODE_VER%
echo 提示：按 Ctrl+C 可停止本地翻译服务。
echo.

node "%SCRIPT_DIR%server\index.js"
if errorlevel 1 (
  echo.
  echo [提示] 服务异常退出，请查看上方报错信息。
  pause
)
endlocal
