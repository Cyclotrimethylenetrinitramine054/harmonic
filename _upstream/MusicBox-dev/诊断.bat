@echo off
rem ---------------------------------------------------------------
rem  MusicBox diagnostic launcher.
rem  Runs the app once and captures Chromium/Electron logs to
rem  diag.log next to this file, so the failure reason becomes
rem  readable instead of just an exit code.
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0"

set "ROOT=%~dp0..\..\"
set "NODE_DIR=%ROOT%_tools\node22\node-v22.20.0-win-x64"
set "TMP_DIR=%ROOT%_tools\etmp"
set "ELECTRON=%ROOT%_upstream\MusicBox-dev\node_modules\electron\dist\electron.exe"
set "APPDIR=%ROOT%_upstream\MusicBox-dev"

if not exist "%TMP_DIR%" mkdir "%TMP_DIR%"
set "PATH=%NODE_DIR%;%PATH%"
set "ELECTRON_RUN_AS_NODE="
set "TEMP=%TMP_DIR%"
set "TMP=%TMP_DIR%"
set "TMPDIR=%TMP_DIR%"

set "LOG=%~dp0diag.log"
echo ===== environment ===== > "%LOG%"
echo OS:                >> "%LOG%"
ver >> "%LOG%" 2>&1
echo electron binary:   %ELECTRON% >> "%LOG%"
echo node dir:          %NODE_DIR% >> "%LOG%"
echo ===== run ===== >> "%LOG%"

echo Running diagnostic, please wait ...
"%ELECTRON%" "%APPDIR%\dist\main\main.js" --expose-gc --no-sandbox --disable-gpu --disable-crash-reporter --enable-logging=stderr --v=1 >> "%LOG%" 2>&1
set "CODE=%ERRORLEVEL%"

echo. >> "%LOG%"
echo exit code: %CODE% >> "%LOG%"

echo.
echo Done. exit code = %CODE%
echo Log written to:
echo   %LOG%
echo Please send that file back.
pause
