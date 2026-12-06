/**
 * 生成 THIRD-PARTY-NOTICES.txt（随包分发的第三方许可清单）。
 *
 * 为什么要它：MIT / BSD / ISC / Apache-2.0 都要求「分发副本时保留版权声明与许可全文」。
 * 我们既把 118 个 npm 包塞进了 app.asar，也随包发了 Python 栈、模型、ffmpeg、Rust 静态库，
 * 但安装目录里一个许可文件都没有（只有 Electron 自带两份），这是实打实的合规缺口。
 *
 * 做法：
 * 1) 遍历 node_modules 里所有真实安装的包，抓 package.json 的 license 字段与 LICENSE/COPYING/NOTICE 文本；
 *    许可全文按内容去重（同一份 MIT 只出现一次），避免堆成几 MB。
 * 2) 追加一段「非 npm 组件」静态清单（Python wheel / Rust crate / 模型 / ffmpeg / 字体），
 *    这部分的事实来自 docs/28-第三方许可与合规审计.md。
 *
 * 用法（构建时自动调用，也可手动跑）：
 *     node _tools/gen-third-party-notices.cjs
 * 或用 PowerShell 包装：pwsh -File _tools/refresh-notices.ps1
 */

const fs = require('node:fs');
const path = require('node:path');

const PROJ = path.resolve(__dirname, '..', '_upstream', 'MusicBox-dev');
const OUT = path.join(PROJ, 'THIRD-PARTY-NOTICES.txt');
const LICENSE_NAME = /^(licen[cs]e|copying|notice|copyright)(\.|-|$)/i;

const seenText = new Map(); // hash -> 首次出现位置
const sections = [];

function hashText(text) {
    // 轻量签名：长度 + 前 200 字符，够用于去重
    return `${text.length}:${text.slice(0, 200)}`;
}

function readMaybe(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

/** 列出一个目录下所有包（含 scope） */
function listPackages(nodeModules) {
    const result = [];
    if (!fs.existsSync(nodeModules)) return result;
    for (const entry of fs.readdirSync(nodeModules, {withFileTypes: true})) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        if (entry.name.startsWith('@')) {
            const scopeDir = path.join(nodeModules, entry.name);
            for (const sub of fs.readdirSync(scopeDir, {withFileTypes: true})) {
                if (sub.isDirectory()) result.push(path.join(scopeDir, sub.name));
            }
            continue;
        }
        if (entry.name === 'node_modules') continue;
        result.push(path.join(nodeModules, entry.name));
    }
    return result;
}

function collectNpmPackages(rootNodeModules, label) {
    const packages = [];
    for (const dir of listPackages(rootNodeModules)) {
        const pkgFile = path.join(dir, 'package.json');
        const raw = readMaybe(pkgFile);
        if (!raw) continue;
        let pkg;
        try {
            pkg = JSON.parse(raw);
        } catch {
            continue;
        }
        if (!pkg.name) continue;

        const license = typeof pkg.license === 'string'
            ? pkg.license
            : (pkg.license && pkg.license.type) || (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type).join(' OR ') : 'UNKNOWN');
        let licenseText = null;
        let licenseFile = null;
        try {
            for (const file of fs.readdirSync(dir)) {
                if (!LICENSE_NAME.test(file)) continue;
                const text = readMaybe(path.join(dir, file));
                if (text && text.length > 40) {
                    licenseText = text;
                    licenseFile = file;
                    break;
                }
            }
        } catch {
            // 读不到就算了，至少记下 license 字段
        }
        packages.push({name: pkg.name, version: pkg.version || '', license, licenseText, licenseFile, label});
    }
    return packages;
}

const all = [
    ...collectNpmPackages(path.join(PROJ, 'node_modules'), 'main'),
    ...collectNpmPackages(path.join(PROJ, 'src', 'renderer', 'node_modules'), 'renderer')
];

// 去重（同一包名+版本只记一次）
const unique = new Map();
for (const pkg of all) {
    const key = `${pkg.name}@${pkg.version}`;
    if (!unique.has(key)) unique.set(key, pkg);
}

const sorted = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));

const header = [
    'HARMONIC —— 第三方组件许可声明（THIRD-PARTY NOTICES）',
    '=====================================================',
    '',
    '本文件由构建脚本自动生成。HARMONIC 自身以 MIT 许可发布：',
    '  Copyright (c) 2025-present asxez（上游 MusicBox）',
    '  Copyright (c) 2025-present Cyclotrimethylenetrinitramine054（HARMONIC 改造）',
    '',
    `生成时间：${new Date().toISOString()}`,
    `npm 包数量：${sorted.length}`,
    ''
].join('\n');

const index = ['', '一、npm 依赖清单（名称 | 版本 | 许可证）', '------------------------------------------'];
for (const pkg of sorted) {
    index.push(`${pkg.name} ${pkg.version} | ${pkg.license}`);
}

const texts = ['', '', '二、npm 依赖许可证全文（按内容去重）', '------------------------------------------'];
for (const pkg of sorted) {
    if (!pkg.licenseText) continue;
    const key = hashText(pkg.licenseText);
    if (seenText.has(key)) {
        texts.push(`\n----- ${pkg.name}@${pkg.version}：许可证文本同 ${seenText.get(key)} -----`);
        continue;
    }
    seenText.set(key, `${pkg.name}@${pkg.version}`);
    texts.push(`\n\n===== ${pkg.name}@${pkg.version}  ${pkg.license}（${pkg.licenseFile}）=====\n`);
    texts.push(pkg.licenseText.trim());
}

const staticSection = `
三、非 npm 组件（Python / 模型 / Rust / ffmpeg / 字体）
--------------------------------------------------------

【Python 运行时】embeddable Python 3.13 —— PSF License 2.0
  许可证全文已随包：<安装目录>\\runtime\\python\\LICENSE.txt

【pip wheels（随包 install-bundle/wheels，55 个）】
  PyTorch 2.15.0+cpu —— Apache-2.0（含 oneDNN / OpenMP / SLEEF / XNNPACK 等第三方）
  transformers / huggingface_hub / safetensors / hf-xet / requests / msgpack —— Apache-2.0
  numpy —— BSD-3-Clause 等复合；scipy / scikit-learn —— BSD-3-Clause
  numba —— BSD-2-Clause；llvmlite —— BSD-2-Clause + Apache-2.0 WITH LLVM-exception
  librosa —— ISC；soundfile —— BSD-3-Clause（内嵌 libsndfile，LGPL-2.1，动态链接）
  soxr —— LGPL-2.1-or-later（静态链接进 soxr_ext.pyd，详见下文「soxr」专段）
  certifi / tqdm —— MPL-2.0
  其余依赖（regex / packaging / pyyaml / pygments / markupsafe / idna / urllib3 …）——
  MIT / BSD / Apache-2.0 / PSF，完整文本见各 wheel 的 *.dist-info 目录

【Rust 静态库（编译进 NativeAudio.node）】
  rodio / wasapi / rubato / biquad / ringbuf / napi / windows-rs 等 —— MIT 或 Apache-2.0
  Symphonia 0.5.5（16 个 crate）—— MPL-2.0，源码：https://github.com/pdeljanov/Symphonia
  encoding_rs —— (Apache-2.0 OR MIT) AND BSD-3-Clause（WHATWG 部分）

【音频分析模型】
  CLAP 权重：laion/clap-htsat-unfused
  Copyright 2022 LAION e.V. and the CLAP authors
  Licensed under the Apache License, Version 2.0
    https://www.apache.org/licenses/LICENSE-2.0
  模型来源：https://huggingface.co/laion/clap-htsat-unfused
  模型卡 license 字段：apache-2.0（权重未作修改，随包分发）
  作者请求（非许可条件）引用：
    Wu, Y., Chen, K., Zhang, T., Hui, Y., Berg-Kirkpatrick, T., & Dubnov, S. (2022).
    Large-scale Contrastive Language-Audio Pretraining with Feature Fusion and
    Keyword-to-Caption Augmentation. arXiv:2211.06687

【soxr】
  soxr 1.2.0 / libsoxr —— LGPL-2.1-or-later，随包分发（位于 Python 运行时的 site-packages）。
  为什么无法移除：librosa 在 librosa/core/audio.py 顶层就 import soxr，
  不装 soxr 连 import librosa 都不可用，而本项目的分析层依赖 librosa。

  本项目自身的重采样已改为 scipy.signal.resample_poly（BSD-3，见 analysis/resample.py），
  运行期不再调用 soxr 的算法；但模块仍随包存在。

  LGPL-2.1 §6 要求提供「可重新链接」的手段，对应做法：
    1. 源码：https://github.com/libsoxr/soxr （libsoxr）
             https://github.com/dofuuz/python-soxr （soxr 的 Python 绑定）
    2. 按上述仓库 README 用你自己的 libsoxr 重新构建 soxr_ext 扩展模块；
    3. 覆盖 <安装目录>\\runtime\\python\\Lib\\site-packages\\soxr\\ 下的扩展模块
       （soxr_ext*.pyd）即可生效，无需重新安装本软件。
  LGPL-2.1 全文见本文件后附许可文本；如构建上与源码不一致，可联系作者索取对应源码。

【FFmpeg】
  本软件随包附带 ffmpeg.exe（BtbN FFmpeg-Builds，win64 LGPL 静态构建，
  版本 N-129501-g48f73e9288-20261204，无 --enable-gpl，无 libx264/libx265/libfdk-aac）。
  FFmpeg 以 LGPLv3 许可分发，完整许可证随包位于 <安装目录>\\resources\\analysis-runtime\\_tools\\ffmpeg\\LICENSE.txt
  （另有 COPYING.GPLv3.txt 供参考，因为 LGPLv3 构建会链接部分 GPLv3 兼容组件）。
  对应源码：https://ffmpeg.org/download.html 与 https://github.com/FFmpeg-Builds/FFmpeg-Builds
  构建细节与校验值见同目录 README-SOURCE.txt。

【字体】
  本软件不随包分发任何字体文件。界面默认使用系统字体；
  若用户在设置中填写了本机已安装的字体名，
  仅通过 CSS font-family 引用该系统字体，不构成字体再分发。
  商业字体的使用授权由用户自行持有。

【Electron / Chromium】
  LICENSE.electron.txt 与 LICENSES.chromium.html 已随包位于应用根目录。
`;

fs.writeFileSync(OUT, [header, ...index, ...texts, staticSection].join('\n'), 'utf8');
const size = fs.statSync(OUT).size;
console.log(`✅ 生成 ${OUT}（${(size / 1024).toFixed(0)} KB，${sorted.length} 个 npm 包）`);
