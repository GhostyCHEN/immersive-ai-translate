@echo off
setlocal
set "PATH=%USERPROFILE%\.local\bin;%LOCALAPPDATA%\Programs\Antigravity;%LOCALAPPDATA%\Antigravity\bin;%ProgramFiles%\nodejs;%APPDATA%\npm;%PATH%"
node "%~dp0native-host.js"
endlocal
