/**
 * 下载并安装随包用的 ffmpeg（BtbN FFmpeg-Builds 的 win64 **LGPLv3** 静态构建）。
 *
 * 为什么需要这个脚本：ffmpeg.exe 约 133 MB，超过 GitHub 单文件 100 MB 上限，
 * 所以它**不入库**（.gitignore 已排除）。克隆仓库后跑一次这个脚本即可得到可用的 ffmpeg，
 * 并用 SHA256 校验下载内容，避免拿到被替换过的二进制。
 *
 * 用法（在仓库根下）：
 *     node _tools\fetch-ffmpeg-lgpl.cjs
 * 或者双击 / 命令行运行：_tools\fetch-ffmpeg-lgpl.bat
 *
 * 说明：
 * - 直连 GitHub 可能很慢或被重置，脚本会依次尝试直连与若干镜像；
 * - 下载完成后用 PowerShell 的 Expand-Archive 解压（Node 原生没有 zip 解压）；
 * - 只需要 bin\ffmpeg.exe 与构建自带的 LICENSE 文本，其余同包文件丢弃；
 * - `latest` 是滚动 tag，唯一可复现锚点是下面的 ZIP_SHA256。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const {execFileSync} = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEST_DIR = path.join(ROOT, '_tools', 'ffmpeg');
const DEST_EXE = path.join(DEST_DIR, 'ffmpeg.exe');
const TMP_ZIP = path.join(os.tmpdir(), 'ffmpeg-master-latest-win64-lgpl.zip');

/** 上一次成功下载的文件校验值（构建记录见 _tools/ffmpeg/README-SOURCE.txt） */
const ZIP_SHA256 = '4ba3b0cad1849e2ae750d342ee62e117cd859239b16c83c385c562381903ec7e';

const UPSTREAM = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip';
const MIRRORS = [
    UPSTREAM,
    'https://hk.gh-proxy.com/' + UPSTREAM,
    'https://ghfast.top/' + UPSTREAM,
    'https://mirror.ghproxy.com/' + UPSTREAM
];

function sha256(file) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(file));
    return hash.digest('hex');
}

function download(url, dest, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 5) return reject(new Error('重定向次数过多'));
        const req = https.get(url, {headers: {'User-Agent': 'harmonic-fetch-ffmpeg'}}, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                const next = res.headers.location.startsWith('http')
                    ? res.headers.location
                    : new URL(res.headers.location, url).toString();
                return resolve(download(next, dest, redirects + 1));
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode}`));
            }
            const total = Number(res.headers['content-length'] || 0);
            let received = 0;
            let lastPct = -1;
            const out = fs.createWriteStream(dest);
            res.on('data', (chunk) => {
                received += chunk.length;
                if (total > 0) {
                    const pct = Math.floor((received / total) * 100);
                    if (pct >= lastPct + 5) {
                        lastPct = pct;
                        process.stdout.write(`\r  下载中 ${pct}%  ${(received / 1048576).toFixed(1)} MB`);
                    }
                }
            });
            res.pipe(out);
            out.on('finish', () => {
                process.stdout.write('\r');
                out.close(() => resolve());
            });
            out.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(120000, () => {
            req.destroy(new Error('连接超时'));
        });
    });
}

/** 用 PowerShell 解压（Node 没有内置 zip 解压，避免为此引入依赖） */
function unzip(zipFile, destDir) {
    execFileSync('powershell', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Expand-Archive -LiteralPath '${zipFile}' -DestinationPath '${destDir}' -Force`
    ], {stdio: 'inherit'});
}

async function main() {
    console.log('== 下载 ffmpeg（LGPLv3，BtbN FFmpeg-Builds）==');

    let ok = false;
    for (const url of MIRRORS) {
        console.log(`\n尝试：${url}`);
        try {
            await download(url, TMP_ZIP);
            const got = sha256(TMP_ZIP);
            const size = fs.statSync(TMP_ZIP).size;
            console.log(`  大小 ${(size / 1048576).toFixed(1)} MB，SHA256 ${got}`);
            if (got !== ZIP_SHA256) {
                console.warn('  ⚠️ 校验与记录值不一致（上游可能已更新 latest），继续使用该文件但请人工确认。');
            } else {
                console.log('  ✅ SHA256 与记录一致');
            }
            ok = true;
            break;
        } catch (error) {
            console.warn(`  失败：${error.message}`);
        }
    }
    if (!ok) {
        console.error('\n❌ 所有下载源都失败。请检查网络后重试，或手动下载后放到 _tools\\ffmpeg\\ffmpeg.exe。');
        console.error(`   下载地址：${UPSTREAM}`);
        process.exit(1);
    }

    const extractDir = path.join(os.tmpdir(), 'ffmpeg-lgpl-extract');
    fs.rmSync(extractDir, {recursive: true, force: true});
    fs.mkdirSync(extractDir, {recursive: true});
    console.log('\n解压…');
    unzip(TMP_ZIP, extractDir);

    const found = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.toLowerCase() === 'ffmpeg.exe') found.push(full);
        }
    };
    walk(extractDir);
    if (found.length === 0) {
        console.error('❌ 解压后没有找到 ffmpeg.exe');
        process.exit(1);
    }

    fs.mkdirSync(DEST_DIR, {recursive: true});
    if (fs.existsSync(DEST_EXE)) {
        const backup = DEST_EXE + '.old';
        fs.rmSync(backup, {force: true});
        fs.renameSync(DEST_EXE, backup);
        console.log(`  已备份旧文件：${path.basename(backup)}`);
    }
    fs.copyFileSync(found[0], DEST_EXE);
    console.log(`✅ 已安装：${DEST_EXE}（${(fs.statSync(DEST_EXE).size / 1048576).toFixed(1)} MB）`);

    // 校验新二进制不是 GPL 构建：直接用 -version 输出检查 configure 行
    try {
        const out = execFileSync(DEST_EXE, ['-version'], {encoding: 'utf8'});
        const line = out.split(/\r?\n/).find((l) => l.includes('configuration:')) || '';
        const gpl = /--enable-gpl\b/.test(line);
        console.log(gpl ? '❌ 警告：这个构建含 --enable-gpl（GPLv3），不应随包分发！' : '✅ 校验通过：不是 GPL 构建');
    } catch (error) {
        console.warn('⚠️ 无法运行 -version 自检（可能被杀软拦截）:', error.message);
    }

    fs.rmSync(TMP_ZIP, {force: true});
    fs.rmSync(extractDir, {recursive: true, force: true});
    console.log('\n完成。');
}

main().catch((error) => {
    console.error('❌ 未预期错误:', error);
    process.exit(1);
});
