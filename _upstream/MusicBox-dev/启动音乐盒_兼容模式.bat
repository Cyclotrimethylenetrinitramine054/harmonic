@echo off
rem ---------------------------------------------------------------
rem  MusicBox launcher - compatibility mode.
rem  Use this if the normal launcher crashes right after start.
rem  Disables GPU acceleration, the Chromium sandbox and the crash
rem  reporter, which are the usual causes of a silent exit on
rem  locked-down or virtualized Windows setups.
rem
rem  Layout-independent: walks up looking for _tools\node22.
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0"

set "TOOLS="
for %%D in ("%~dp0.." "%~dp0..\.." "%~dp0..\..\..") do (
    if not defined TOOLS if exist "%%~fD\_tools\node22\node-v22.20.0-win-x64\node.exe" set "TOOLS=%%~fD\_tools"
)
if not defined TOOLS (
    echo [ERROR] cannot find _tools\node22 by walking up from: %~dp0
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
echo Starting MusicBox in compatibility mode ...
"%~dp0node_modules\electron\dist\electron.exe" "%~dp0dist\main\main.js" --expose-gc --disable-gpu --no-sandbox --disable-crash-reporter --disable-software-rasterizer --disable-dev-shm-usage
set "CODE=%ERRORLEVEL%"
echo.
echo Exited with code %CODE%
pause
