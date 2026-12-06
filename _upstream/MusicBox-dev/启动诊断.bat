@echo off
rem ---------------------------------------------------------------
rem  Diagnostic launcher: same environment as the normal launcher,
rem  but stdout/stderr + Chromium log go to files so the agent can
rem  read why the window never appears.
rem  ASCII-only on purpose (cmd reads .bat as ANSI).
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
set "ELECTRON_ENABLE_LOGGING=1"

set "OUT=%~dp0diag-out.log"
set "ERR=%~dp0diag-err.log"
set "CHROME=%~dp0diag-chromium.log"
if exist "%OUT%" del /q "%OUT%"
if exist "%ERR%" del /q "%ERR%"
if exist "%CHROME%" del /q "%CHROME%"

echo Running with diagnostics. Logs:
echo   %OUT%
echo   %ERR%
echo   %CHROME%
echo.

"%~dp0node_modules\electron\dist\electron.exe" "%~dp0dist\main\main.js" --expose-gc --enable-logging=file --log-file="%CHROME%" %* > "%OUT%" 2> "%ERR%"
set "CODE=%ERRORLEVEL%"
echo.
echo Exited with code %CODE%
echo.
echo --- console output ---
type "%OUT%"
echo --- stderr ---
type "%ERR%"
pause
