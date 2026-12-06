@echo off
rem ---------------------------------------------------------------
rem  Copy MusicBox + portable Node to an ASCII-only directory so we
rem  can test whether the Chinese project path is what crashes
rem  Electron.
rem
rem  Source path is derived from %~dp0 (this script lives in the
rem  project tree), so no non-ASCII byte ever appears in this file.
rem  Target: E:\mb-test
rem ---------------------------------------------------------------
setlocal
set "TARGET=E:\mb-test"
set "SRC=%~dp0MusicBox-dev"
set "NODESRC=%~dp0..\_tools\node22"

if not exist "%TARGET%\" (
    echo [ERROR] target folder missing: %TARGET%
    echo Create it first, then run this script again.
    pause
    exit /b 1
)
if not exist "%SRC%\" (
    echo [ERROR] source missing: %SRC%
    pause
    exit /b 1
)

echo.
echo Copying MusicBox  -^>  %TARGET%\MusicBox-dev
echo (about 660 MB, this takes a minute or two)
robocopy "%SRC%" "%TARGET%\MusicBox-dev" /E /NFL /NDL /NJH /NJS /R:1 /W:1
echo.

echo Copying portable Node 22  -^>  %TARGET%\_tools\node22
robocopy "%NODESRC%" "%TARGET%\_tools\node22" /E /NFL /NDL /NJH /NJS /R:1 /W:1
if not exist "%TARGET%\_tools\etmp" mkdir "%TARGET%\_tools\etmp"

echo.
echo ============================================================
echo  Done.
echo  Now double-click:
echo    %TARGET%\MusicBox-dev\  ^(run the launcher .bat inside^)
echo ============================================================
pause
