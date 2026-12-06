# 重新生成 THIRD-PARTY-NOTICES.txt（随包分发的第三方许可清单）
#
# 为什么需要：MIT / BSD / ISC / Apache-2.0 都要求分发副本时保留版权声明与许可全文。
# 安装包里既有 655 个 npm 包（app.asar 内），也随包发了 Python 栈、CLAP 权重、
# Rust 静态库与 ffmpeg，因此每次打包前都要刷新这份清单，避免与依赖版本漂移。
#
# 用法：
#     pwsh -File _tools\refresh-notices.ps1

$ErrorActionPreference = 'Stop'

$generator = Join-Path $PSScriptRoot 'gen-third-party-notices.cjs'
if (-not (Test-Path -LiteralPath $generator)) {
    throw "找不到生成器：$generator"
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    throw '未找到 node，请先安装 Node.js 22+'
}

# 依赖必须在 _upstream/MusicBox-dev 下装好（npm install + install:renderer），
# 否则只能生成空清单——生成器会如实报告 0 个包，不会假装成功。
& $node.Source $generator
exit $LASTEXITCODE
