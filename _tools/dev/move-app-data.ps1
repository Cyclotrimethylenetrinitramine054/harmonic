# Move the installed app's data aside so the OLD (buggy) uninstaller skips its
# cross-volume stash step during upgrade. Same-volume move = instant rename.
$ErrorActionPreference = 'Continue'
$log = @()

$src = 'E:\HARMONIC\MusicBoxData'
$stashDir = 'E:\HARMONIC-preserve'
$dst = Join-Path $stashDir 'MusicBoxData'

$log += "src_exists=$(Test-Path -LiteralPath $src)"
if (Test-Path -LiteralPath $src) {
    New-Item -ItemType Directory -Force -Path $stashDir | Out-Null
    if (Test-Path -LiteralPath $dst) {
        $log += "stash_目标已存在，先检查是否为空"
    } else {
        try {
            Move-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop
            $log += "moved=ok"
        } catch {
            $log += "moved=FAILED $($_.Exception.Message)"
        }
    }
}

$log += "src_exists_after=$(Test-Path -LiteralPath $src)"
$log += "dst_exists=$(Test-Path -LiteralPath $dst)"
if (Test-Path -LiteralPath $dst) {
    $files = (Get-ChildItem -LiteralPath $dst -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object)
    $log += "dst_files=$($files.Count)"
}
$log | Set-Content -LiteralPath 'E:\music-player\_tools\dev\move-data-report.txt' -Encoding UTF8
