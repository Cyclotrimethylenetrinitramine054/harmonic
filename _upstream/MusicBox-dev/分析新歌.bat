@echo off
rem ---------------------------------------------------------------
rem  Analyze new tracks and refresh the radio data snapshot.
rem  Run this after adding music to the library folders; the player
rem  only sees tracks that exist in data\radio\radio.json.
rem  ASCII-only on purpose (cmd reads .bat as ANSI).
rem ---------------------------------------------------------------
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set "ROOT=%~dp0..\.."
pushd "%ROOT%"
if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] .venv not found under %CD%
    popd
    pause
    exit /b 1
)
set "PYTHONPATH=%CD%\_tools"

echo [1/3] incremental analysis (skips unchanged files) ...
".venv\Scripts\python.exe" analysis\run_analysis.py
if errorlevel 1 goto :done

echo [2/3] retry previously failed files ...
".venv\Scripts\python.exe" analysis\run_analysis.py --retry-failed

echo [3/3] export radio data for the player ...
".venv\Scripts\python.exe" _tools\export_radio_data.py

:done
echo.
echo Finished. Restart MusicBox to pick up the new snapshot.
popd
pause
