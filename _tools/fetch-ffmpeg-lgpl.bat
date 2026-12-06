@echo off
rem Download the bundled ffmpeg (BtbN FFmpeg-Builds, win64 LGPLv3 static build).
rem ffmpeg.exe is ~133 MB, which is above GitHub's 100 MB per-file limit, so it is NOT
rem committed to the repository. Run this once after cloning, before building.
setlocal
cd /d "%~dp0.."
node "%~dp0fetch-ffmpeg-lgpl.cjs"
echo.
pause
