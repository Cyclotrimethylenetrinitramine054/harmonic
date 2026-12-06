/**
 * 便携模式路径引导
 *
 * 目标：**打包版所有可变数据都落在 exe 同级的 `MusicBoxData\` 里**，整个文件夹拷走即可迁移，
 * 不再散落在 `%APPDATA%\musicbox` 与工程树里。
 *
 * 布局（exe 目录为 `<dir>`）：
 * ```
 * <dir>\MusicBox.exe
 * <dir>\runtime\venv\...            可选：随包分发的 Python 环境（同机迁移可用，换机需重建）
 * <dir>\MusicBoxData\
 *   userData\         ← app.setPath('userData')：配置 json、Preferences、缓存
 *   sessionData\      ← app.setPath('sessionData')：Chromium 缓存 / Cookies / GPU 缓存
 *   logs\             ← app.setPath('logs')
 *   crashDumps\       ← app.setPath('crashDumps')
 *   data\radio\       ← radio.json / vectors.f32 / label-overrides.json（可写）
 *   out\              ← features.db 等分析产物（可写）
 *   models\           ← CLAP 模型缓存（可写，体积大）
 * ```
 *
 * 约束：
 * 1. `applyPortablePaths()` 必须在 `app.whenReady()` **之前**调用，且要在任何模块读
 *    `app.getPath('userData')` 之前（ConfigManager / WindowManager / 各 Controller 都在构造时读）。
 *    因此它在 main.ts 里是**第一条 import**。
 * 2. exe 目录不可写时（例如装到 Program Files）自动退回系统默认路径，只打 warn，不阻塞启动。
 * 3. 开发版（`!app.isPackaged`）保持原样，避免影响调试。
 * 4. 覆盖手段：环境变量 `MUSICBOX_PORTABLE_DIR` 指定数据根；或 exe 目录放 `portable.txt`
 *    （第一行写自定义数据根）——用于「程序在 C 盘、数据想放 D 盘」这类场景。
 */

import {app} from 'electron';
import * as fs from 'fs';
import * as path from 'path';

/** 便携布局下所有路径的唯一来源 */
export interface PortableLayout {
    /** 是否为便携模式（打包版且 exe 目录可写） */
    portable: boolean;
    /** 数据根目录（便携模式下是 `<exe>\MusicBoxData`） */
    dataRoot: string;
    userDataDir: string;
    sessionDir: string;
    logsDir: string;
    crashDumpsDir: string;
    /** radio.json / vectors.f32 / label-overrides.json 所在目录（可写） */
    radioDir: string;
    /** features.db 等分析产物目录（可写） */
    analysisOutDir: string;
    /** CLAP 模型缓存目录（可写） */
    modelCacheDir: string;
    /** 随包分发的 Python 解释器候选（按优先级，第一个存在的为准） */
    pythonCandidates: string[];
    /** 随包分发的分析代码根（analysis/ 与 _tools/ 的父目录）候选 */
    analysisRootCandidates: string[];
}

const DATA_DIR_NAME = 'MusicBoxData';
const MARKER_FILE = 'portable.txt';

let cached: PortableLayout | null = null;

/** exe 所在目录；开发版下这是 node_modules\electron\dist，不能拿来当数据根 */
function getExeDir(): string {
    return path.dirname(process.execPath);
}

/** 打包后 resources 目录（asar 同级） */
function getResourcesDir(): string {
    return process.resourcesPath;
}

function readMarkerRoot(): string | null {
    const envRoot = process.env.MUSICBOX_PORTABLE_DIR;
    if (envRoot && envRoot.trim()) return path.resolve(envRoot.trim());

    try {
        const marker = path.join(getExeDir(), MARKER_FILE);
        if (!fs.existsSync(marker)) return null;
        const firstLine = fs.readFileSync(marker, 'utf8').split(/\r?\n/)[0].trim();
        return firstLine ? path.resolve(firstLine) : null;
    } catch {
        return null;
    }
}

/** 目录是否可建可写（用临时探针文件判定，避免只看 existsSync） */
function isWritableDir(dir: string): boolean {
    try {
        fs.mkdirSync(dir, {recursive: true});
        const probe = path.join(dir, '.write-probe');
        fs.writeFileSync(probe, 'ok');
        fs.rmSync(probe, {force: true});
        return true;
    } catch {
        return false;
    }
}

/** 开发版用：从若干起点向上找「工程根」（含 analysis/run_analysis.py 的目录） */
function findProjectRoot(): string | null {
    const starts = [process.cwd(), getResourcesDir(), getExeDir()];
    for (const start of starts) {
        let dir = path.resolve(start);
        for (let depth = 0; depth < 8; depth++) {
            if (fs.existsSync(path.join(dir, 'analysis', 'run_analysis.py'))) return dir;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    return null;
}

/** 开发版用：沿用原来的向上搜索规则找 data/radio（有 radio.json 者优先） */
function findDevRadioDir(projectRoot: string | null): string {
    const candidates: string[] = [];
    if (projectRoot) {
        // 本仓库的实际布局：工程根/_upstream/MusicBox-dev/data/radio
        candidates.push(path.join(projectRoot, '_upstream', 'MusicBox-dev', 'data', 'radio'));
        candidates.push(path.join(projectRoot, 'data', 'radio'));
    }
    let dir = path.resolve(process.cwd());
    for (let depth = 0; depth < 8; depth++) {
        candidates.push(path.join(dir, 'data', 'radio'));
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    for (const candidate of candidates) {
        if (fs.existsSync(path.join(candidate, 'radio.json'))) return candidate;
    }
    return candidates[0] ?? path.join(process.cwd(), 'data', 'radio');
}

/** 便携模式首次运行时，从旧位置 `%APPDATA%\musicbox` 一次性导入的配置类文件 */
const LEGACY_IMPORT_FILES = [
    'window-config.json',
    'music-folders-settings.json',
    'tray-settings.json',
    'hardware-acceleration-settings.json',
    'music-library-cache.json',
    'Preferences'
];

/** 便携模式首次运行时整体导入的目录（体积可控、丢了最麻烦的那些） */
const LEGACY_IMPORT_DIRS = ['CoverCache', 'download-plugins'];

/**
 * 一次性把旧版留在 `%APPDATA%\musicbox` 的配置/缓存搬进便携目录。
 *
 * 只在「便携模式 + 旧目录存在 + 尚未导入过」时执行；用 `.imported-from-legacy` 做标记，
 * 避免用户手动删了某条配置后又被旧值覆盖。所有失败只 warn，绝不阻塞启动。
 */
function importLegacyUserData(layout: PortableLayout): void {
    if (!layout.portable) return;

    const marker = path.join(layout.userDataDir, '.imported-from-legacy');
    if (fs.existsSync(marker)) return;

    let legacyDir: string;
    try {
        legacyDir = path.join(app.getPath('appData'), 'musicbox');
    } catch {
        return;
    }
    if (!fs.existsSync(legacyDir)) return;

    let copied = 0;
    for (const name of LEGACY_IMPORT_FILES) {
        const src = path.join(legacyDir, name);
        const dst = path.join(layout.userDataDir, name);
        try {
            // 目标已存在就不覆盖：用户可能已经在便携版里改过
            if (fs.existsSync(src) && !fs.existsSync(dst)) {
                fs.copyFileSync(src, dst);
                copied++;
            }
        } catch (error) {
            console.warn(`⚠️ 迁移旧配置失败: ${name}`, error);
        }
    }

    for (const name of LEGACY_IMPORT_DIRS) {
        const src = path.join(legacyDir, name);
        const dst = path.join(layout.userDataDir, name);
        try {
            if (!fs.existsSync(src)) continue;
            // 只在目标为空时整目录搬，防止覆盖便携版里已有内容
            if (fs.existsSync(dst) && fs.readdirSync(dst).length > 0) continue;
            fs.cpSync(src, dst, {recursive: true, force: false, errorOnExist: false});
            copied++;
        } catch (error) {
            console.warn(`⚠️ 迁移旧缓存目录失败: ${name}`, error);
        }
    }

    try {
        fs.writeFileSync(marker, `imported from ${legacyDir} at ${new Date().toISOString()}\n`);
    } catch {
        // 标记写不了就下次再导一遍，无害
    }
    console.log(`📥 已从 ${legacyDir} 导入 ${copied} 项旧配置/缓存（仅首次运行）`);
}

function buildLayout(): PortableLayout {
    const packaged = app.isPackaged;
    const exeDir = getExeDir();
    const resourcesDir = getResourcesDir();

    // 数据根：显式指定 > exe 同级 MusicBoxData > 开发版沿用系统默认
    const wantedRoot = readMarkerRoot() ?? (packaged ? path.join(exeDir, DATA_DIR_NAME) : null);

    let portable = false;
    let dataRoot: string;
    let baseUserData: string;

    if (wantedRoot && isWritableDir(wantedRoot)) {
        portable = true;
        dataRoot = wantedRoot;
        baseUserData = path.join(wantedRoot, 'userData');
    } else {
        if (wantedRoot) {
            console.warn(`⚠️ 便携目录不可写，退回系统默认路径: ${wantedRoot}`);
        }
        // 非便携：沿用 Electron 默认，dataRoot 设为 userData 的父级仅作占位
        baseUserData = app.getPath('userData');
        dataRoot = baseUserData;
    }

    const pythonCandidates: string[] = [];
    const pushCandidate = (p: string): void => {
        if (p && !pythonCandidates.includes(p)) pythonCandidates.push(p);
    };
    if (process.env.MUSICBOX_PYTHON) pushCandidate(path.resolve(process.env.MUSICBOX_PYTHON));
    // 安装时装好的 embeddable Python（安装器解压 + 离线装依赖到这里，优先级最高：
    // 依赖已经齐全，探测会直接判 ready，不必再走 venv 创建流程）
    pushCandidate(path.join(exeDir, 'runtime', 'python', 'python.exe'));
    pushCandidate(path.join(resourcesDir, 'runtime', 'python', 'python.exe'));
    // 便携 / 打包分发的运行时
    pushCandidate(path.join(exeDir, 'runtime', 'venv', 'Scripts', 'python.exe'));
    pushCandidate(path.join(resourcesDir, 'runtime', 'venv', 'Scripts', 'python.exe'));
    pushCandidate(path.join(dataRoot, 'runtime', 'venv', 'Scripts', 'python.exe'));
    // 工程树里的开发环境（开发版 / 绿色版旁边放了工程树时）
    pushCandidate(path.resolve(resourcesDir, '..', '..', '..', '.venv', 'Scripts', 'python.exe'));
    pushCandidate(path.resolve(exeDir, '..', '..', '..', '.venv', 'Scripts', 'python.exe'));

    const analysisRootCandidates: string[] = [];
    const pushRoot = (p: string): void => {
        if (p && !analysisRootCandidates.includes(p)) analysisRootCandidates.push(p);
    };
    if (process.env.MUSICBOX_PROJECT_ROOT) pushRoot(path.resolve(process.env.MUSICBOX_PROJECT_ROOT));
    pushRoot(path.join(exeDir, 'analysis-runtime'));      // 便携目录里自带的代码副本
    pushRoot(path.join(resourcesDir, 'analysis-runtime')); // 随包分发的代码
    pushRoot(path.join(exeDir, 'analysis-bundle'));
    pushRoot(path.resolve(resourcesDir, '..', '..', '..')); // 绿色版与工程树同级时的兜底
    pushRoot(path.resolve(exeDir, '..', '..', '..'));

    const layout: PortableLayout = {
        portable,
        dataRoot,
        userDataDir: path.join(baseUserData, portable ? '' : ''),
        // 便携模式下 sessionData 与 userData 平级，避免出现 MusicBoxData\userData\sessionData 的嵌套
        sessionDir: path.join(dataRoot, 'sessionData'),
        logsDir: path.join(dataRoot, 'logs'),
        crashDumpsDir: path.join(dataRoot, 'crashDumps'),
        radioDir: path.join(dataRoot, 'data', 'radio'),
        analysisOutDir: path.join(dataRoot, 'out'),
        modelCacheDir: path.join(dataRoot, 'models'),
        pythonCandidates,
        analysisRootCandidates
    };

    if (!portable) {
        // 开发版：保持原有的工程树布局，避免把分析产物写到 %APPDATA% 里另起一份，
        // 否则开发调试时会出现「DB 在 AppData、旧 DB 在工程根」两套数据互相打架。
        const projectRoot = findProjectRoot();
        layout.sessionDir = app.getPath('sessionData');
        layout.logsDir = app.getPath('logs');
        layout.crashDumpsDir = app.getPath('crashDumps');
        layout.radioDir = findDevRadioDir(projectRoot);
        layout.analysisOutDir = projectRoot ? path.join(projectRoot, 'out') : path.join(dataRoot, 'out');
        layout.modelCacheDir = projectRoot ? path.join(projectRoot, '_models') : path.join(dataRoot, 'models');
        // 开发版的 Python/代码根候选补上工程树
        if (projectRoot) {
            const devPython = path.join(projectRoot, '.venv', 'Scripts', 'python.exe');
            if (!layout.pythonCandidates.includes(devPython)) {
                layout.pythonCandidates.unshift(devPython);
            }
            if (!layout.analysisRootCandidates.includes(projectRoot)) {
                layout.analysisRootCandidates.unshift(projectRoot);
            }
        }
    }

    return layout;
}

/**
 * 应用便携路径。**必须尽早调用**（main.ts 第一条 import，且在任何 getPath('userData') 之前）。
 * 幂等：重复调用只返回上次结果。
 */
export function applyPortablePaths(): PortableLayout {
    if (cached) return cached;

    const layout = buildLayout();

    if (layout.portable) {
        // userData 要单独再判一次可写：它是所有配置文件的家，写不了就别破坏 Electron 启动
        if (isWritableDir(layout.userDataDir)) {
            app.setPath('userData', layout.userDataDir);
            app.setPath('sessionData', layout.sessionDir);
            app.setPath('logs', layout.logsDir);
            try {
                app.setPath('crashDumps', layout.crashDumpsDir);
            } catch {
                // 某些平台不支持 crashDumps 覆盖，忽略
            }
        } else {
            console.warn(`⚠️ 便携 userData 不可写，退回系统默认: ${layout.userDataDir}`);
            layout.portable = false;
        }
    }

    for (const dir of [
        layout.userDataDir,
        layout.sessionDir,
        layout.logsDir,
        layout.crashDumpsDir,
        layout.radioDir,
        layout.analysisOutDir,
        layout.modelCacheDir
    ]) {
        try {
            fs.mkdirSync(dir, {recursive: true});
        } catch (error) {
            console.warn(`⚠️ 创建目录失败: ${dir}`, error);
        }
    }

    cached = layout;
    console.log(
        `📦 数据目录: ${layout.portable ? '便携模式' : '系统默认'} root=${layout.dataRoot} ` +
        `radio=${layout.radioDir} analysisOut=${layout.analysisOutDir}`
    );

    // 首次运行的旧配置导入（只在便携模式且未导入过时生效）
    importLegacyUserData(layout);

    return layout;
}

/** 取已应用的布局（未调用过 applyPortablePaths 时先应用一次） */
export function getPortableLayout(): PortableLayout {
    return cached ?? applyPortablePaths();
}

/** 找第一个存在的 Python 解释器 */
export function resolvePythonExe(): string | null {
    const layout = getPortableLayout();
    for (const candidate of layout.pythonCandidates) {
        try {
            if (candidate && fs.existsSync(candidate)) return candidate;
        } catch {
            // 忽略单点异常，继续找
        }
    }
    return null;
}
