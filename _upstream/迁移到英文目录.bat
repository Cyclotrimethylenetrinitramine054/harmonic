@echo off
rem ---------------------------------------------------------------
rem  Migrate the whole project to an ASCII-only path.
rem
rem  WHY: Electron crashes (0xC0000005, null write, very early in
rem  startup) when its install path contains non-ASCII characters.
rem  The current project path is Chinese, so all Electron work must
rem  live somewhere like E:\music-player.
rem
rem  This script only COPIES. The old folder is left untouched so it
rem  still works as a rollback until you verify the new one.
rem
rem  Source path is derived from %~dp0, so this file stays pure ASCII.
rem ---------------------------------------------------------------
setlocal
set "SRC=%~dp0.."
pushd "%SRC%"
set "SRC=%CD%"
popd

set "DST=E:\music-player"

echo Source : %SRC%
echo Target : %DST%
echo.

robocopy "%SRC%" "%DST%" /E /NFL /NDL /NJH /NJS /R:1 /W:1 ^
  /XD "%SRC%\.tmp" ^
      "%SRC%\_spike\target" ^
      "%SRC%\_spike\target-native" ^
      "%SRC%\_spike\wasapi-probe\target" ^
      "%SRC%\_tools\npm-cache" ^
      "%SRC%\_tools\etmp" ^
      "%SRC%\_tools\_edge" ^
      "%SRC%\_models\models--laion--larger_clap_music"

set "RC=%ERRORLEVEL%"
echo.
echo robocopy exit code: %RC%  (0-7 = success, 8+ = problem)
echo.
echo ============================================================
echo  Next steps:
echo   1. Open a NEW DSH session with working dir: %DST%
echo   2. In that session run:
echo        $env:PYTHONPATH='%DST%\_tools'
echo        .venv\Scripts\python.exe analysis\run_analysis.py
echo        (double-click _upstream\MusicBox-dev launcher .bat)
echo   3. Only after the new location is verified, delete the old
echo      Chinese-path folder.
echo ============================================================
pause
