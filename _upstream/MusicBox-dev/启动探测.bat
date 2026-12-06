@echo off
rem ---------------------------------------------------------------
rem  Renderer-crash probe: runs 4 launch variants back to back and
rem  writes one summary log. Nothing is installed, nothing is left
rem  running. ASCII-only on purpose (cmd reads .bat as ANSI).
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
set "PATH=%NODE_DIR%;%PATH%"
set "ELECTRON_RUN_AS_NODE="
set "TEMP=%TMP_DIR%"
set "TMP=%TMP_DIR%"
set "TMPDIR=%TMP_DIR%"

if exist "E:\PowerShell\7\pwsh.exe" (
    set "PWSH=E:\PowerShell\7\pwsh.exe"
) else (
    set "PWSH=pwsh"
)

echo Running probe suite (about 1 minute, 4 short launches)...
echo.
"%PWSH%" -NoProfile -ExecutionPolicy Bypass -File "%TMP_DIR%\probe-suite.ps1"
echo.
echo Done. Summary: %TMP_DIR%\probe-summary.log
pause
