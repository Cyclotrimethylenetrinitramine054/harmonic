# P1 验证环境安装脚本
# 用法：在项目根目录执行  .\_tools\install_env.ps1
# 说明：本机 shell 是受限令牌 + 工作区 ACL 沙箱，Python 的 os.mkdir(0o700) 会写出
#       自己都写不进去的目录，因此所有 pip 调用都必须经 _tools\sandboxfix.py 包装。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$py   = 'E:\Python313\python.exe'

if (-not (Test-Path $py)) { throw "找不到 Python 3.13: $py" }

$env:PYTHONPATH = Join-Path $root '_tools'
$target = Join-Path $root '_pysite'
$req    = Join-Path $PSScriptRoot 'requirements-p1.txt'

& $py (Join-Path $PSScriptRoot 'sandboxfix.py') -m pip --disable-pip-version-check `
    install --target $target --upgrade -r $req

Write-Host "`n[ok] 安装完成 -> $target"
