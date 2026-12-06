@echo off
rem ---------------------------------------------------------------
rem  Fallback launcher: keeps Chromium's GPU acceleration disabled.
rem  Use this when the normal launcher starts but the window stays
rem  blank / invisible. ASCII-only on purpose (cmd reads .bat as ANSI).
rem ---------------------------------------------------------------
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "TOOLS="
for %%D in ("%~dp0.." "%~dp0..\.." "%~dp0..\..\..") do (
    if not defined TOOLS if exist "%%~fD\_tools\node22\node-v22.20.0-win-x64\node.exe" set "TOOLS=%%~fD\_tools"
)
if not defined TOOLS (
    echo [ERROR] cannot find _tools\node22
    pause
    exit /b 1
)

set "NODE_DIR=%TOOLS%\node22\node-v22.20.0-win-x64"
set "TMP_DIR=%TOOLS%\etmp"
if not exist "%TMP_DIR%" mkdir "%TMP_DIR%"

set "PATH=%NODE_DIR%;%PATH%"
set "ELECTRON_RUN_AS_NODE="
set "TEMP=%TMP_DIR%"
set "TMP=%TMP_DIR%"
set "TMPDIR=%TMP_DIR%"

echo TOOLS = %TOOLS%
echo Starting MusicBox (GPU disabled fallback) ...
"%~dp0node_modules\electron\dist\electron.exe" "%~dp0dist\main\main.js" --expose-gc --no-sandbox --disable-gpu
set "CODE=%ERRORLEVEL%"
echo.
echo Exited with code %CODE%
pause
