@echo off
rem ---------------------------------------------------------------
rem  MusicBox launcher (ASCII-only on purpose: cmd reads .bat as
rem  ANSI, so any non-ASCII byte here would be mangled).
rem
rem  Layout-independent: it walks up from this script looking for
rem  _tools\node22, so it works both in the original project tree
rem  (..\_upstream\MusicBox-dev) and in a flattened copy
rem  (E:\mb-test\MusicBox-dev).
rem ---------------------------------------------------------------
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "TOOLS="
for %%D in ("%~dp0.." "%~dp0..\.." "%~dp0..\..\..") do (
    if not defined TOOLS if exist "%%~fD\_tools\node22\node-v22.20.0-win-x64\node.exe" set "TOOLS=%%~fD\_tools"
)
if not defined TOOLS (
    echo [ERROR] cannot find _tools\node22 by walking up from:
    echo         %~dp0
    pause
    exit /b 1
)

set "NODE_DIR=%TOOLS%\node22\node-v22.20.0-win-x64"
set "TMP_DIR=%TOOLS%\etmp"
if not exist "%TMP_DIR%" mkdir "%TMP_DIR%"

set "PATH=%NODE_DIR%;%PATH%"
rem this env var makes Electron behave like plain node, must be cleared
set "ELECTRON_RUN_AS_NODE="
set "TEMP=%TMP_DIR%"
set "TMP=%TMP_DIR%"
set "TMPDIR=%TMP_DIR%"

echo TOOLS = %TOOLS%
echo Starting MusicBox ...
rem --no-sandbox: Chromium sandbox init crashes on this machine (0x80000003 before
rem               the main script even runs). Verified by the 4-variant probe suite.
"%~dp0node_modules\electron\dist\electron.exe" "%~dp0dist\main\main.js" --expose-gc --no-sandbox
set "CODE=%ERRORLEVEL%"
echo.
echo Exited with code %CODE%
pause
