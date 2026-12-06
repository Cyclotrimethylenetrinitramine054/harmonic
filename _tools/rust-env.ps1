# 在 PowerShell 里准备 Rust 构建环境（含 MSVC）。
#
# 说明：
# - 所有路径都从本脚本位置推导，整个项目可以直接搬目录，不需要改这里。
# - 本机 cargo 走 schannel，受限令牌下会 SEC_E_NO_CREDENTIALS；
#   依赖已预先 fetch，之后一律用 --offline 构建。
# - MSVC 的 link.exe 需要 LIB/INCLUDE，直接从 vcvars64.bat 导出。
#
# 用法：
#   . _tools/rust-env.ps1        # 点号调用，环境变量留在当前会话
#   cargo build --release --offline

$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$env:RUSTUP_HOME = Join-Path $ProjectRoot '_rust\rustup'
$env:CARGO_HOME  = Join-Path $ProjectRoot '_rust\cargo'
$env:PATH = "$env:CARGO_HOME\bin;$env:PATH"

$vswhere = 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) { throw '找不到 vswhere.exe，无法定位 MSVC' }

$instance = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
    -format value -property installationPath | Select-Object -First 1
if (-not $instance) { throw '没有安装 C++ 生成工具（MSVC）' }

$vcvars = Join-Path $instance 'VC\Auxiliary\Build\vcvars64.bat'
if (-not (Test-Path $vcvars)) { throw "找不到 $vcvars" }

# 把 vcvars 设置的环境变量导入当前 PowerShell 会话
$lines = & cmd /c "call `"$vcvars`" >nul 2>&1 && set"
foreach ($line in $lines) {
    if ($line -match '^([^=]+)=(.*)$') {
        $name = $Matches[1]
        $value = $Matches[2]
        if ($name -notin @('PROMPT', 'PSModulePath')) {
            Set-Item -Path "env:$name" -Value $value
        }
    }
}

# 构建目录放项目内（MSVC 能正确处理中文路径；GNU 工具链会乱码，已弃用）
if (-not $env:CARGO_TARGET_DIR) {
    $env:CARGO_TARGET_DIR = Join-Path $ProjectRoot '_spike\target'
}

Write-Host "[rust-env] project : $ProjectRoot"
Write-Host "[rust-env] MSVC    : $instance"
Write-Host "[rust-env] target  : $env:CARGO_TARGET_DIR"
& cargo --version
