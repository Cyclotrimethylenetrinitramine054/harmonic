/**
 * 分析用 Python 环境探测与按需准备
 *
 * 背景：绿色版自带 `runtime\venv`，但这个 venv 的 `pyvenv.cfg` 里 `home` 是本机绝对路径
 * （如 `E:\Python313`）。换到没有同版本 Python 的机器上，这个 venv 直接起不来。
 *
 * 所以策略是**先探测、再决定要不要装**：
 * 1. 依次探测：随包 venv → 数据目录 venv → `MUSICBOX_PYTHON` → 本机系统 Python；
 * 2. 对每个候选跑一次「版本 + 关键依赖是否存在」的探测（用 `find_spec`，不真的 import，秒级）；
 * 3. 四类结论：`ready`（能用）/ `missing-packages`（Python 在，缺依赖）/ `too-old`（版本过低）/
 *    `not-found`（没装 Python）/ `broken`（候选存在但跑不起来，典型是 venv 的 home 失效）；
 * 4. `ready` 才允许跑分析；`missing-packages` / `too-old` 时可以用 `preparePythonEnvironment()`
 *    基于本机 Python 新建 venv 并 `pip install -r requirements-analysis.txt`。
 *
 * 依赖清单以 `requirements-analysis.txt` 为准（随包分发在 `analysis-runtime\requirements-analysis.txt`）。
 *
 * 性能约束（为什么这么写）：
 * - 单个解释器探测用 `spawnSync(python, ['-c', script])`，脚本里只用 `importlib.util.find_spec`，
 *   **绝不 import torch**（真 import 要好几秒，乘以候选数量会拖死启动）；
 * - 系统 Python 的发现（py 启动器 / where / 扫目录 / 读注册表）是**惰性**的：只有在
 *   随包/数据目录/环境变量这些候选全都不 ready 时才会去跑，避免正常机器上白花几百毫秒；
 * - 所有子进程都带 `timeout` + `windowsHide`，避免探测卡死或闪黑框。
 */

import {spawn, spawnSync} from 'child_process';
import type {ChildProcess} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {getPortableLayout} from '../../core/PortablePaths';
import type {PortableLayout} from '../../core/PortablePaths';

/** 环境状态 */
export type PythonEnvState = 'ready' | 'missing-packages' | 'too-old' | 'not-found' | 'broken';

/** 解释器来源，用于日志与排障 */
export type PythonEnvSource =
    | 'bundled-venv'
    | 'resources-venv'
    | 'data-venv'
    | 'env-var'
    | 'system'
    | 'none';

/** 一次探测的完整结论 */
export interface PythonEnvReport {
    state: PythonEnvState;
    /** 最终选中的解释器；未就绪时为 null */
    exe: string | null;
    /** 形如 "3.13.15" */
    version: string | null;
    /** [major, minor] */
    majorMinor: [number, number] | null;
    source: PythonEnvSource;
    /** 缺失的关键依赖模块名（import 名，不是 pip 包名） */
    missingModules: string[];
    /** 人类可读结论 + 建议，直接可以塞进 UI/toast */
    details: string;
    /** 探测过程中试过的候选路径（排障用） */
    candidatesTried: string[];
    /** requirements 文件路径；找不到为 null */
    requirementsPath: string | null;
    /** 是否具备「自动创建环境」的前提（有可用的基础 Python + requirements 文件） */
    canPrepare: boolean;
    /** 可用于创建 venv 的基础 Python（系统解释器） */
    basePython: string | null;
}

/** 准备环境的进度回调 */
export type PrepareLogger = (line: string) => void;

/** 准备环境的结果 */
export interface PrepareResult {
    ok: boolean;
    message: string;
    report: PythonEnvReport;
}

/** 分析链路必需的关键依赖（import 名）。缺任何一个都算 missing-packages */
export const REQUIRED_MODULES: readonly string[] = [
    'numpy',
    'torch',
    'transformers',
    'librosa',
    'sklearn',
    'scipy',
    'soundfile'
];

/** 允许的最低 Python 版本（torch / transformers 的最低要求取较保守者） */
export const MIN_PYTHON: readonly [number, number] = [3, 10];

/** 建议安装的 Python 版本（用于文案） */
const RECOMMENDED_PYTHON = '3.13';

/** torch 基线版本与 CPU 专用索引（避免默认拉到 2.5GB 的 CUDA 包） */
const TORCH_VERSION = '2.15.0';
const TORCH_CPU_INDEX = 'https://download.pytorch.org/whl/cpu';

/** 单次解释器探测的超时（正常 100~300ms，15s 足够兜住慢盘/杀软扫描） */
const PROBE_TIMEOUT_MS = 15_000;

/** 未就绪结果的缓存时长：60 秒内不重复探测（用户刚装完 Python 时不会被缓存坑太久） */
const NOT_READY_CACHE_TTL_MS = 60_000;

/** 报告里 candidatesTried 的上限 */
const MAX_CANDIDATES_TRIED = 20;

/** 系统 Python 候选上限（防止 PATH 里塞了几十个解释器） */
const MAX_SYSTEM_CANDIDATES = 16;

/** 单个候选最多探测多少个路径（总量兜底，最坏情况也不会探到天荒地老） */
const MAX_PROBED_CANDIDATES = 24;

/** 各步骤超时：装 torch 这类大包要留足时间 */
const VENV_TIMEOUT_MS = 120_000;
const PIP_BOOTSTRAP_TIMEOUT_MS = 600_000;
/**
 * pip 安装的「空闲超时」：只要还有输出（下载进度、Collecting…）就一直放行。
 * 慢网下 200-300 MB 可能跑上一两个小时，用总时长一刀切会把已经装好的部分白白丢掉。
 */
const PIP_IDLE_TIMEOUT_MS = 5 * 60_000;
/** pip 安装的硬上限，纯防呆（真空闲判定由 PIP_IDLE_TIMEOUT_MS 负责） */
const PIP_TOTAL_TIMEOUT_MS = 6 * 60 * 60_000;
/** pip 自身的 socket 超时（与上面的空闲超时是两回事） */
const PIP_BOOTSTRAP_IDLE_MS = 2 * 60_000;

/**
 * pip 索引源候选（按顺序尝试，成功的那个就用于后续步骤）。
 *
 * 背景：2026-12-04 实测，清华 TUNA 对 `numpy==2.5.5` 的 wheel 返回 404/403
 * （PyPI 上该版本真实存在且未撤下，路径也一致），说明是镜像侧未同步或限流。
 * 单镜像一旦卡住整个安装就失败，所以按列表依次回退，最后兜底官方源。
 * `MUSICBOX_PIP_INDEX` 可以强制指定单个源（跳过候选列表）。
 */
const PIP_INDEX_CANDIDATES: readonly string[] = [
    'https://pypi.tuna.tsinghua.edu.cn/simple',
    'https://mirrors.aliyun.com/pypi/simple',
    'https://mirrors.cloud.tencent.com/pypi/simple',
    'https://pypi.org/simple'
];

/** 解析本次要用的 pip 索引源列表（环境变量优先，其次内置候选） */
function resolvePipIndexes(): string[] {
    const fromEnv = process.env.MUSICBOX_PIP_INDEX;
    if (fromEnv && fromEnv.trim()) return [fromEnv.trim()];
    return [...PIP_INDEX_CANDIDATES];
}

/** pip 输出里只留最后几行给 UI（完整输出没有展示价值） */
const TAIL_LIMIT = 20;
const STEP_LOG_LINES = 5;

/** 环境变量里给分析用的解释器 */
const PYTHON_ENV_VAR = 'MUSICBOX_PYTHON';

const REQUIREMENTS_FILENAME = 'requirements-analysis.txt';

/** Windows 商店版的 python.exe 是个「打开商店」的存根，跑起来必然非 0 退出，必须跳过 */
const STORE_STUB_MARKER = `${path.sep}windowsapps${path.sep}`;

/** 缓存：就绪结果常驻，未就绪结果 60 秒过期 */
let cachedReport: {report: PythonEnvReport; at: number} | null = null;

/** 缓存：系统 Python 发现结果（成本高，与报告缓存同生命周期） */
let systemCandidatesCache: string[] | null = null;

let probeScriptCache: string | null = null;

/** 深拷贝报告，避免调用方（UI 状态）改坏缓存对象 */
function cloneReport(report: PythonEnvReport): PythonEnvReport {
    return {
        ...report,
        majorMinor: report.majorMinor ? [report.majorMinor[0], report.majorMinor[1]] : null,
        missingModules: [...report.missingModules],
        candidatesTried: [...report.candidatesTried]
    };
}

/** 清掉探测缓存（安装环境后必须调用） */
export function invalidatePythonProbe(): void {
    cachedReport = null;
    systemCandidatesCache = null;
}

/* -------------------------------------------------------------------------- */
/* 基础工具                                                                    */
/* -------------------------------------------------------------------------- */

function safeResolve(value: string): string | null {
    try {
        const trimmed = value.trim().replace(/^"+|"+$/g, '');
        if (!trimmed) return null;
        return path.resolve(trimmed);
    } catch {
        return null;
    }
}

function fileExists(file: string): boolean {
    try {
        return fs.existsSync(file);
    } catch {
        return false;
    }
}

/** 版本比较：只有 [major, minor]，torch 之类不关心 patch */
function isVersionAtLeast(majorMinor: readonly [number, number], min: readonly [number, number]): boolean {
    if (majorMinor[0] !== min[0]) return majorMinor[0] > min[0];
    return majorMinor[1] >= min[1];
}

/** 版本比较：把 patch 也算上，用于「记录最高版本的那个」 */
function compareFullVersion(a: string, b: string): number {
    const pa = a.split('.').map(part => Number.parseInt(part, 10));
    const pb = b.split('.').map(part => Number.parseInt(part, 10));
    for (let index = 0; index < Math.max(pa.length, pb.length); index++) {
        const va = Number.isFinite(pa[index] ?? 0) ? (pa[index] ?? 0) : 0;
        const vb = Number.isFinite(pb[index] ?? 0) ? (pb[index] ?? 0) : 0;
        if (va !== vb) return va - vb;
    }
    return 0;
}

/** `sys.executable` 是否指向 venv（venv 里的 python 不适合当 basePython，会继承原来的 home 依赖） */
function looksLikeVenvExe(exe: string): boolean {
    const normalized = exe.replace(/\//g, '\\').toLowerCase();
    return normalized.includes('\\venv\\') || normalized.includes('\\.venv\\');
}

function sourceLabel(source: PythonEnvSource): string {
    switch (source) {
        case 'bundled-venv':
            return '随包 venv';
        case 'resources-venv':
            return '随包资源 venv';
        case 'data-venv':
            return '数据目录 venv';
        case 'env-var':
            return '环境变量指定';
        case 'system':
            return '本机';
        default:
            return '未知来源';
    }
}

/** 「检测到……但缺依赖」句式里的主语，避免拼出「本机 Python Python 3.12」这种重复词 */
function detectedSubject(source: PythonEnvSource, version: string): string {
    switch (source) {
        case 'bundled-venv':
            return `随包 venv 中的 Python ${version}`;
        case 'resources-venv':
            return `随包资源 venv 中的 Python ${version}`;
        case 'data-venv':
            return `数据目录 venv 中的 Python ${version}`;
        case 'env-var':
            return `环境变量指定的 Python ${version}`;
        case 'system':
            return `本机 Python ${version}`;
        default:
            return `Python ${version}`;
    }
}

/* -------------------------------------------------------------------------- */
/* 探测单个解释器                                                              */
/* -------------------------------------------------------------------------- */

interface ProbeOk {
    version: string;
    majorMinor: [number, number];
    impl: string;
    /** 探测回来的 sys.executable（venv 里会指向 venv 自己，用于识别来源） */
    sysExe: string;
    missing: string[];
}

type SingleProbe = {ok: true; value: ProbeOk} | {ok: false; reason: string};

/** 探测脚本：只做 find_spec，不 import（import torch 要好几秒） */
function buildProbeScript(): string {
    if (probeScriptCache) return probeScriptCache;
    const modules = JSON.stringify([...REQUIRED_MODULES]);
    probeScriptCache = [
        'import json, sys, importlib.util',
        `mods = ${modules}`,
        'missing = []',
        'for m in mods:',
        '    try:',
        '        if importlib.util.find_spec(m) is None:',
        '            missing.append(m)',
        '    except Exception:',
        // find_spec 对半损坏的包可能抛异常，抛了就当缺
        '        missing.append(m)',
        'print(json.dumps({"version": sys.version.split()[0],'
        + ' "impl": sys.implementation.name, "exe": sys.executable, "missing": missing}))'
    ].join('\n');
    return probeScriptCache;
}

/** 从 stdout 里取最后一行合法 JSON（Python 可能在前面打 warning） */
function parseProbePayload(stdout: string): ProbeOk | null {
    const lines = stdout.split(/\r?\n/).reverse();
    for (const line of lines) {
        const text = line.trim();
        if (!text.startsWith('{') || !text.endsWith('}')) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            continue;
        }
        if (!parsed || typeof parsed !== 'object') continue;
        const record = parsed as Record<string, unknown>;
        const version = typeof record.version === 'string' ? record.version : '';
        if (!version) continue;
        const parts = version.split('.');
        const major = Number.parseInt(parts[0] ?? '', 10);
        const minor = Number.parseInt(parts[1] ?? '', 10);
        if (!Number.isFinite(major) || !Number.isFinite(minor)) continue;
        const missingRaw = Array.isArray(record.missing) ? record.missing : [];
        const missing = missingRaw.filter((item): item is string => typeof item === 'string');
        return {
            version,
            majorMinor: [major, minor],
            impl: typeof record.impl === 'string' ? record.impl : 'unknown',
            sysExe: typeof record.exe === 'string' ? record.exe : '',
            missing
        };
    }
    return null;
}

/**
 * 探测一个解释器：版本 + 依赖是否齐全。
 * 任何失败（文件不存在、启动错误、超时、非 0 退出、输出不合法）都折成 `{ok:false}`，绝不抛。
 */
function probeSinglePython(exe: string): SingleProbe {
    if (!fileExists(exe)) return {ok: false, reason: '文件不存在'};
    try {
        const result = spawnSync(exe, ['-c', buildProbeScript()], {
            encoding: 'utf8',
            timeout: PROBE_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024,
            env: {
                ...process.env,
                // 路径里有中文时，默认 cp936 输出会让 JSON 解码出乱码
                PYTHONIOENCODING: 'utf-8',
                PYTHONUTF8: '1',
                PYTHONDONTWRITEBYTECODE: '1'
            }
        });
        if (result.error) {
            const message = result.error.message || String(result.error);
            return {ok: false, reason: `启动失败：${message}`};
        }
        if (result.status !== 0) {
            const stderr = (typeof result.stderr === 'string' ? result.stderr : '').trim();
            const brief = stderr.split(/\r?\n/).slice(-3).join(' | ').slice(0, 300);
            const status = result.status === null ? '无退出码（可能超时）' : `退出码 ${result.status}`;
            return {ok: false, reason: `${status}${brief ? `：${brief}` : ''}`};
        }
        const stdout = typeof result.stdout === 'string' ? result.stdout : '';
        const payload = parseProbePayload(stdout);
        if (!payload) return {ok: false, reason: '输出不是预期的 JSON（可能不是 CPython）'};
        return {ok: true, value: payload};
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {ok: false, reason: `探测异常：${message}`};
    }
}

/* -------------------------------------------------------------------------- */
/* 候选解释器收集                                                              */
/* -------------------------------------------------------------------------- */

interface CandidateSpec {
    source: PythonEnvSource;
    /** 惰性解析出该来源下所有存在（或值得一试）的解释器路径 */
    resolve: () => string[];
}

/** 跑一条命令只取 stdout（探测/发现阶段用，失败一律当空） */
function runCapture(exe: string, args: readonly string[], timeoutMs: number): string {
    try {
        const result = spawnSync(exe, [...args], {
            encoding: 'utf8',
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 4 * 1024 * 1024
        });
        if (result.error || result.status !== 0) return '';
        return typeof result.stdout === 'string' ? result.stdout : '';
    } catch {
        return '';
    }
}

/** 枚举某个父目录下匹配 `pattern` 的子目录，拼上 python.exe */
function globPythonUnder(parent: string, pattern: RegExp): string[] {
    const found: string[] = [];
    try {
        for (const entry of fs.readdirSync(parent, {withFileTypes: true})) {
            if (!entry.isDirectory()) continue;
            if (!pattern.test(entry.name)) continue;
            const exe = path.join(parent, entry.name, 'python.exe');
            if (fileExists(exe)) found.push(exe);
        }
    } catch {
        // 目录不存在 / 无权限：正常情况，忽略
    }
    return found;
}

/** 读注册表里的 Python 安装路径（读不到就返回空，绝不抛） */
function collectRegistryPython(): string[] {
    if (process.platform !== 'win32') return [];
    const found: string[] = [];
    const keys = [
        'HKLM\\SOFTWARE\\Python\\PythonCore',
        'HKCU\\SOFTWARE\\Python\\PythonCore',
        'HKLM\\SOFTWARE\\WOW6432Node\\Python\\PythonCore'
    ];
    for (const key of keys) {
        const text = runCapture('reg', ['query', key, '/s'], 8_000);
        if (!text) continue;
        for (const line of text.split(/\r?\n/)) {
            const match = line.match(/REG_SZ\s+(.+?)\s*$/);
            if (!match) continue;
            const value = (match[1] ?? '').trim();
            if (!value) continue;
            // ExecutablePath 直接给 exe；InstallPath 给目录，需要拼 python.exe
            found.push(/\.exe$/i.test(value) ? value : path.join(value, 'python.exe'));
        }
    }
    return found;
}

/** 找本机系统 Python：py 启动器 → where/which → 扫 PATH → 常见安装目录 → 注册表 */
function discoverSystemPython(): string[] {
    if (systemCandidatesCache) return systemCandidatesCache;

    const found: string[] = [];
    const seen = new Set<string>();
    const add = (candidate: string | null | undefined): void => {
        if (!candidate) return;
        const resolved = safeResolve(candidate);
        if (!resolved) return;
        if (resolved.toLowerCase().includes(STORE_STUB_MARKER)) return;
        // pythonw.exe 是无控制台解释器的 GUI 版本：spawnSync 拿不到它的 stdout，
        // 探测必然判成 broken，反而把「环境正常」误报成「环境损坏」。直接排除。
        if (/pythonw\.exe$/i.test(resolved)) return;
        if (!fileExists(resolved)) return;
        const key = resolved.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        found.push(resolved);
    };

    // 1) py 启动器：Windows 上最可靠，能找到没进 PATH 的安装
    if (process.platform === 'win32') {
        for (const line of runCapture('py', ['-3', '-c', 'import sys;print(sys.executable)'], PROBE_TIMEOUT_MS)
            .split(/\r?\n/)) {
            const text = line.trim();
            if (text && /\.exe$/i.test(text)) add(text);
        }
    }

    // 2) PATH 里的 python/python3
    const launcher = process.platform === 'win32' ? 'where' : 'which';
    const pathNames = process.platform === 'win32'
        ? ['python', 'python3']
        : ['python3', 'python'];
    for (const name of pathNames) {
        for (const line of runCapture(launcher, [name], 10_000).split(/\r?\n/)) add(line);
    }

    // 3) 自己扫 PATH（where 缺失或输出被截断时兜底）
    const pathExts = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!dir) continue;
        for (const ext of pathExts) add(path.join(dir, ext));
    }

    // 4) 常见安装目录（官方安装包的默认位置）
    const env = process.env;
    const pythonParents = [
        env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Python') : '',
        env.ProgramFiles ?? '',
        env['ProgramFiles(x86)'] ?? '',
        'C:\\',
        'D:\\',
        'E:\\'
    ];
    for (const parent of pythonParents) {
        if (!parent) continue;
        // `C:\Python313` 这种放在盘符根下；其他目录下是 `Python313` 子目录
        for (const exe of globPythonUnder(parent, /^Python3\d*$/i)) add(exe);
    }

    // 5) 注册表（额外兜底，try/catch 由 runCapture 保证）
    for (const exe of collectRegistryPython()) add(exe);

    systemCandidatesCache = found.slice(0, MAX_SYSTEM_CANDIDATES);
    return systemCandidatesCache;
}

/** 按 PortablePaths 的布局信息拼出候选顺序 */
function buildCandidateSpecs(layout: PortableLayout | null): CandidateSpec[] {
    const exeDir = path.dirname(process.execPath);
    const resourcesPath = (process as NodeJS.Process & {resourcesPath?: string}).resourcesPath;
    const resourcesDir = resourcesPath && resourcesPath.trim()
        ? resourcesPath
        : path.resolve(exeDir, 'resources');
    const dataRoot = layout?.dataRoot ?? path.join(exeDir, 'MusicBoxData');

    const venvExe = (base: string): string => path.join(base, 'runtime', 'venv', 'Scripts', 'python.exe');

    const specs: CandidateSpec[] = [
        {source: 'bundled-venv', resolve: () => [venvExe(exeDir)]},
        {source: 'resources-venv', resolve: () => [venvExe(resourcesDir)]},
        {source: 'data-venv', resolve: () => [venvExe(dataRoot)]},
        {
            source: 'env-var',
            resolve: () => {
                const fromEnv = process.env[PYTHON_ENV_VAR];
                const resolved = fromEnv ? safeResolve(fromEnv) : null;
                return resolved ? [resolved] : [];
            }
        }
    ];

    // 便携布局里已经算好的额外候选（开发版工程根 `.venv`、绿色版与工程树同级等），
    // 排在显式来源之后、系统 Python 之前，避免重复实现一套目录推断。
    const explicit = new Set<string>();
    for (const exe of [
        venvExe(exeDir),
        venvExe(resourcesDir),
        venvExe(dataRoot),
        safeResolve(process.env[PYTHON_ENV_VAR] ?? '') ?? ''
    ]) {
        if (exe) explicit.add(exe.toLowerCase());
    }
    const extraCandidates: string[] = [];
    const extraSeen = new Set<string>();
    for (const candidate of layout?.pythonCandidates ?? []) {
        const resolved = candidate ? safeResolve(candidate) : null;
        if (!resolved) continue;
        const key = resolved.toLowerCase();
        if (explicit.has(key) || extraSeen.has(key)) continue;
        extraSeen.add(key);
        extraCandidates.push(resolved);
    }
    if (extraCandidates.length > 0) {
        // 工程树/绿色版自带的 venv：来源归到「随包 venv」，UI 文案上等同随包环境
        specs.push({
            source: 'bundled-venv',
            resolve: () => extraCandidates.filter(exe => fileExists(exe))
        });
    }

    specs.push({source: 'system', resolve: () => discoverSystemPython()});
    return specs;
}

/** 找 requirements 清单：从分析代码根候选往上找 3 级，再兜底 exe/data 目录 */
function findRequirementsPath(layout: PortableLayout | null): string | null {
    const dirs: string[] = [];
    const seen = new Set<string>();
    const pushDir = (dir: string): void => {
        const resolved = safeResolve(dir);
        if (!resolved) return;
        const key = resolved.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        dirs.push(resolved);
    };
    const pushWithAncestors = (start: string, depth: number): void => {
        const resolved = safeResolve(start);
        if (!resolved) return;
        let current = resolved;
        for (let level = 0; level <= depth; level++) {
            pushDir(current);
            const parent = path.dirname(current);
            if (parent === current) break;
            current = parent;
        }
    };

    for (const root of layout?.analysisRootCandidates ?? []) {
        // `<analysisRoot>\requirements-analysis.txt` 与它的上一级（工程树布局里清单在仓库根）
        pushWithAncestors(root, 2);
    }
    if (layout) {
        pushWithAncestors(layout.dataRoot, 1);
    }
    const resourcesPath = (process as NodeJS.Process & {resourcesPath?: string}).resourcesPath;
    if (resourcesPath) pushWithAncestors(resourcesPath, 2);
    pushWithAncestors(path.dirname(process.execPath), 2);
    pushWithAncestors(process.cwd(), 2);

    for (const dir of dirs) {
        const candidate = path.join(dir, REQUIREMENTS_FILENAME);
        if (fileExists(candidate)) return candidate;
    }
    return null;
}

/* -------------------------------------------------------------------------- */
/* 探测主流程                                                                  */
/* -------------------------------------------------------------------------- */

interface SuccessEntry {
    exe: string;
    source: PythonEnvSource;
    value: ProbeOk;
}

interface FailureEntry {
    exe: string;
    source: PythonEnvSource;
    reason: string;
}

function emptyReport(state: PythonEnvState, details: string): PythonEnvReport {
    return {
        state,
        exe: null,
        version: null,
        majorMinor: null,
        source: 'none',
        missingModules: [],
        details,
        candidatesTried: [],
        requirementsPath: null,
        canPrepare: false,
        basePython: null
    };
}

function doProbe(): PythonEnvReport {
    let layout: PortableLayout | null = null;
    try {
        layout = getPortableLayout();
    } catch (error) {
        // 布局拿不到也要能探测（Electron 未就绪 / 单元测试环境），退化成 exe 同级推断
        console.warn('⚠️ 读取便携布局失败，Python 探测退化为默认路径推断:', error);
    }

    const requirementsPath = findRequirementsPath(layout);
    const specs = buildCandidateSpecs(layout);

    const candidatesTried: string[] = [];
    const triedSeen = new Set<string>();
    const recordTried = (exe: string): void => {
        if (candidatesTried.length >= MAX_CANDIDATES_TRIED) return;
        const key = exe.toLowerCase();
        if (triedSeen.has(key)) return;
        triedSeen.add(key);
        candidatesTried.push(exe);
    };

    let ready: SuccessEntry | null = null;
    let tooOldBest: SuccessEntry | null = null;
    let missingBest: SuccessEntry | null = null;
    let basePythonBest: SuccessEntry | null = null;
    const failures: FailureEntry[] = [];
    let probedCount = 0;

    outer:
    for (const spec of specs) {
        let exeList: string[];
        try {
            exeList = spec.resolve();
        } catch {
            continue;
        }
        for (const exe of exeList) {
            if (probedCount >= MAX_PROBED_CANDIDATES) break outer;
            // 先记录再判存在：不存在的候选也要出现在 candidatesTried 里。
            // 干净机器上如果这里不记，排障时就只能看到「triedCount: 0」，
            // 完全无法判断探测到底跑没跑、找过哪些路径。
            recordTried(exe);
            if (!fileExists(exe)) continue;
            probedCount++;

            const probe = probeSinglePython(exe);
            if (!probe.ok) {
                failures.push({exe, source: spec.source, reason: probe.reason});
                console.warn(`⚠️ Python 候选不可用: ${exe}（${probe.reason}）`);
                continue;
            }

            const value = probe.value;
            if (value.impl !== 'cpython') {
                console.warn(`⚠️ Python 候选不是 CPython（impl=${value.impl}）: ${exe}`);
            }
            const entry: SuccessEntry = {exe, source: spec.source, value};

            if (isVersionAtLeast(value.majorMinor, MIN_PYTHON) && value.missing.length === 0) {
                ready = entry;
                break outer;
            }
            if (!isVersionAtLeast(value.majorMinor, MIN_PYTHON)) {
                if (!tooOldBest || compareFullVersion(value.version, tooOldBest.value.version) > 0) {
                    tooOldBest = entry;
                }
                continue;
            }
            // 版本达标：更新「缺得最少」的候选
            if (!missingBest || value.missing.length < missingBest.value.missing.length) {
                missingBest = entry;
            }
            // basePython 优先非 venv 的系统解释器（venv 里的 python 会继承原来的 home）
            if (!basePythonBest) {
                basePythonBest = entry;
            } else {
                const currentIsVenv = looksLikeVenvExe(value.sysExe || exe);
                const bestIsVenv = looksLikeVenvExe(basePythonBest.value.sysExe || basePythonBest.exe);
                if (bestIsVenv && !currentIsVenv) {
                    basePythonBest = entry;
                } else if (bestIsVenv === currentIsVenv
                    && compareFullVersion(value.version, basePythonBest.value.version) > 0) {
                    basePythonBest = entry;
                }
            }
        }
    }

    // ready 时探测会提前短路，此时把选中的解释器本身记为 basePython：
    // 随包环境日后被外部破坏时，还能拿它（或同版本 Python）重建。
    const basePython = basePythonBest ? basePythonBest.exe : (ready ? ready.exe : null);
    const canPrepare = basePython !== null && requirementsPath !== null;

    if (ready) {
        const source = ready.source;
        const report: PythonEnvReport = {
            state: 'ready',
            exe: ready.exe,
            version: ready.value.version,
            majorMinor: ready.value.majorMinor,
            source,
            missingModules: [],
            details: `分析环境就绪：Python ${ready.value.version}（${sourceLabel(source)}）`,
            candidatesTried,
            requirementsPath,
            canPrepare,
            basePython
        };
        console.log(`🐍 ${report.details} 路径=${ready.exe}`);
        return report;
    }

    // 有版本达标的 Python 只是缺依赖时，优先报 missing-packages（可一键安装）；
    // 只有当「一个版本达标的都没有」时才报 too-old（此时只能让用户自己装新版）。
    if (missingBest && basePython !== null) {
        const missing = [...missingBest.value.missing];
        return {
            state: 'missing-packages',
            exe: missingBest.exe,
            version: missingBest.value.version,
            majorMinor: missingBest.value.majorMinor,
            source: missingBest.source,
            missingModules: missing,
            details: `检测到${detectedSubject(missingBest.source, missingBest.value.version)}，`
                + `但缺少分析依赖：${missing.join('、')}（可一键安装）`,
            candidatesTried,
            requirementsPath,
            canPrepare,
            basePython
        };
    }

    if (tooOldBest) {
        return {
            state: 'too-old',
            exe: tooOldBest.exe,
            version: tooOldBest.value.version,
            majorMinor: tooOldBest.value.majorMinor,
            source: tooOldBest.source,
            missingModules: [...tooOldBest.value.missing],
            details: `检测到 Python ${tooOldBest.value.version}，低于分析所需的 `
                + `${MIN_PYTHON[0]}.${MIN_PYTHON[1]}，请安装 Python ${RECOMMENDED_PYTHON} `
                + `（https://www.python.org/downloads/ ，安装时勾选 Add Python to PATH）`,
            candidatesTried,
            requirementsPath,
            canPrepare,
            basePython
        };
    }

    // 走到这里说明：没有任何一个候选能正常启动（或者根本没有候选）
    if (probedCount > 0) {
        const firstFailure = failures[0];
        // 用解释器所在目录名做标识（venv 里的 exe 在 Scripts\ 下，往上取一层才是环境名）
        const describeExe = (exe: string): string => {
            const parent = path.dirname(exe);
            return path.basename(parent).toLowerCase() === 'scripts'
                ? path.basename(path.dirname(parent))
                : path.basename(parent);
        };
        const failedNames = [...new Set(failures.map(item => describeExe(item.exe)).filter(Boolean))].slice(0, 3);
        const canRebuild = basePython !== null;
        const rebuildHint = canRebuild
            ? '可基于本机 Python 重建'
            : `且未找到可用的本机 Python ${MIN_PYTHON[0]}.${MIN_PYTHON[1]}+，请先安装 Python ${RECOMMENDED_PYTHON}`;
        const venvHint = firstFailure && (firstFailure.source === 'bundled-venv'
            || firstFailure.source === 'resources-venv'
            || firstFailure.source === 'data-venv');
        const details = venvHint
            ? `随包 Python 环境已失效（venv 指向的解释器不存在），${rebuildHint}`
            : `检测到 ${failures.length} 个 Python 候选但都无法启动`
                + `（${failedNames.join('、') || '来源不明'}），${rebuildHint}`;
        return {
            state: 'broken',
            exe: null,
            version: null,
            majorMinor: null,
            source: firstFailure ? firstFailure.source : 'none',
            missingModules: [],
            details,
            candidatesTried,
            requirementsPath,
            canPrepare,
            basePython
        };
    }

    return {
        ...emptyReport(
            'not-found',
            `未检测到 Python ${MIN_PYTHON[0]}.${MIN_PYTHON[1]}+。分析功能需要 Python，`
            + `请先安装 Python ${RECOMMENDED_PYTHON} 或点「准备分析环境」`
        ),
        candidatesTried,
        requirementsPath,
        canPrepare: false,
        basePython: null
    };
}

/**
 * 探测分析用 Python 环境。默认走缓存，`force: true` 强制重新探测。
 * 该函数必须**不抛异常**，任何异常都归结为一个 state。
 */
export function probePythonEnvironment(options?: {force?: boolean}): PythonEnvReport {
    const force = options?.force === true;
    if (!force && cachedReport) {
        const ready = cachedReport.report.state === 'ready';
        const fresh = Date.now() - cachedReport.at < NOT_READY_CACHE_TTL_MS;
        if (ready || fresh) return cloneReport(cachedReport.report);
    }

    let report: PythonEnvReport;
    try {
        report = doProbe();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('⚠️ 探测 Python 环境时发生未预期错误:', error);
        report = emptyReport('not-found', `探测 Python 环境时出错：${message}`);
    }

    cachedReport = {report, at: Date.now()};
    return cloneReport(report);
}

/* -------------------------------------------------------------------------- */
/* 准备环境                                                                    */
/* -------------------------------------------------------------------------- */

interface RunResult {
    ok: boolean;
    code: number | null;
    tail: string[];
    timedOut: boolean;
}

/** 目录可写探针（与 PortablePaths 同思路：真的写一个文件，而不是只看 existsSync） */
function isWritableDir(dir: string): boolean {
    try {
        fs.mkdirSync(dir, {recursive: true});
        const probe = path.join(dir, `.write-probe-${process.pid}`);
        fs.writeFileSync(probe, 'ok');
        fs.rmSync(probe, {force: true});
        return true;
    } catch {
        return false;
    }
}

/** 是否是 venv 目录（有 pyvenv.cfg 才敢删，避免误删用户自己放的目录） */
function isVenvDir(dir: string): boolean {
    return fileExists(path.join(dir, 'pyvenv.cfg'));
}

/** 选 venv 落地位置：优先 exe 同级（便携），不可写退到数据目录 */
function chooseVenvDir(layout: PortableLayout | null): {ok: true; dir: string} | {ok: false; message: string} {
    const exeDir = path.dirname(process.execPath);
    const dataRoot = layout?.dataRoot ?? path.join(exeDir, 'MusicBoxData');
    const candidates = [
        path.join(exeDir, 'runtime', 'venv'),
        path.join(dataRoot, 'runtime', 'venv')
    ];

    const skipped: string[] = [];
    for (const dir of candidates) {
        if (fileExists(dir) && !isVenvDir(dir)) {
            // 已存在且不是 venv：宁可换位置也不删用户的东西
            skipped.push(dir);
            continue;
        }
        if (!isWritableDir(path.dirname(dir))) {
            skipped.push(dir);
            continue;
        }
        return {ok: true, dir};
    }

    return {
        ok: false,
        message: '找不到可写的环境目录（已尝试：'
            + candidates.join('、')
            + (skipped.length > 0 ? `；跳过的位置：${skipped.join('、')}` : '')
            + '）。请检查安装目录权限，或以管理员身份运行一次。'
    };
}

/**
 * 跑一条命令并收集输出尾部。用 spawn 而不是 spawnSync：
 * pip 安装可能跑几分钟，spawnSync 会把主进程（含 UI）整段阻塞住。
 */
function runCommand(
    exe: string,
    args: readonly string[],
    timeoutMs: number,
    idleMs = 0
): Promise<RunResult> {
    return new Promise<RunResult>(resolve => {
        const tail: string[] = [];
        let settled = false;
        let timedOut = false;
        let pending = '';

        const pushLine = (line: string): void => {
            const text = line.replace(/\r$/, '');
            if (!text.trim()) return;
            tail.push(text.slice(0, 500));
            while (tail.length > TAIL_LIMIT) tail.shift();
        };
        const consume = (chunk: Buffer | string): void => {
            pending += chunk.toString();
            const lines = pending.split(/\r?\n/);
            pending = lines.pop() ?? '';
            for (const line of lines) pushLine(line);
            if (pending.length > 2_000) {
                pushLine(pending);
                pending = '';
            }
        };
        const finish = (result: RunResult): void => {
            if (settled) return;
            settled = true;
            resolve(result);
        };

        let child: ChildProcess;
        try {
            child = spawn(exe, [...args], {
                windowsHide: true,
                env: {
                    ...process.env,
                    // 让 pip 输出不带进度条转义，UI 里更好读
                    PIP_DISABLE_PIP_VERSION_CHECK: '1',
                    PYTHONIOENCODING: 'utf-8',
                    PYTHONUTF8: '1'
                }
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            finish({ok: false, code: null, tail: [`启动失败：${message}`], timedOut: false});
            return;
        }

        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill();
            } catch {
                // 进程已退出
            }
        }, timeoutMs);

        // 空闲超时：只要还有输出就重置。慢网下载几十 MB 时会持续有进度行，
        // 因此不会像固定总时长那样在装到一半时被杀掉。
        let idleTimer: NodeJS.Timeout | null = null;
        const armIdle = (): void => {
            if (idleMs <= 0) return;
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                timedOut = true;
                pushLine(`（${Math.round(idleMs / 1000)} 秒没有任何输出，判定为卡死）`);
                try {
                    child.kill();
                } catch {
                    // 进程已退出
                }
            }, idleMs);
        };
        const rawConsume = consume;
        const consumeWithIdle = (chunk: Buffer | string): void => {
            rawConsume(chunk);
            armIdle();
        };

        child.stdout?.on('data', consumeWithIdle);
        child.stderr?.on('data', consumeWithIdle);
        armIdle();
        child.on('error', (error: Error) => {
            clearTimeout(timer);
            if (idleTimer) clearTimeout(idleTimer);
            pushLine(`进程错误：${error.message}`);
            finish({ok: false, code: null, tail, timedOut});
        });
        child.on('close', (code: number | null) => {
            clearTimeout(timer);
            if (idleTimer) clearTimeout(idleTimer);
            if (pending) pushLine(pending);
            finish({ok: code === 0 && !timedOut, code, tail, timedOut});
        });
    });
}

/** 数一下离线 wheel 目录里有多少个 .whl */
function countWheels(dir: string): number {
    try {
        if (!fileExists(dir)) return 0;
        return fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.whl')).length;
    } catch {
        return 0;
    }
}

/**
 * 依赖装好后删掉随包的 wheel 目录，省出几百 MB。
 * 只删 `analysis-runtime\wheels` 这种随包目录，避免误删用户数据；
 * 删除失败只记一行日志（不影响分析功能）。
 */
function pruneBundledWheels(dir: string, log: PrepareLogger): void {
    try {
        if (!fileExists(dir)) return;
        if (!/[\\/]analysis-runtime[\\/]wheels$/i.test(dir)) return;

        let bytes = 0;
        for (const name of fs.readdirSync(dir)) {
            try {
                bytes += fs.statSync(path.join(dir, name)).size;
            } catch {
                // 单个文件读不到就跳过，不影响整体统计
            }
        }
        fs.rmSync(dir, {recursive: true, force: true});
        log(`🧹 依赖已装好，删除随包 wheel 释放 ${Math.round(bytes / 1048576)} MB（位置：${dir}）`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`⚠️ 删除随包 wheel 失败（不影响使用）：${message}`);
    }
}

/** 跑一步并把「开始 / 结果 / 尾部输出」丢给 onLog */
async function runStep(
    onLog: PrepareLogger,
    label: string,
    exe: string,
    args: readonly string[],
    timeoutMs: number,
    idleMs = 0
): Promise<RunResult> {
    onLog(`🔄 ${label}：${path.basename(exe)} ${args.join(' ')}`);
    const startedAt = Date.now();
    const result = await runCommand(exe, args, timeoutMs, idleMs);
    for (const line of result.tail.slice(-STEP_LOG_LINES)) onLog(`   ${line}`);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (result.ok) {
        onLog(`✅ ${label}完成（${seconds}s）`);
    } else {
        const status = result.timedOut ? '超时被终止' : `退出码 ${result.code ?? 'null'}`;
        onLog(`❌ ${label}失败（${seconds}s，${status}）`);
    }
    return result;
}

function buildStepFailureMessage(label: string, result: RunResult): string {
    const tail = result.tail.slice(-20);
    const status = result.timedOut ? `超时被终止` : `退出码 ${result.code ?? 'null'}`;
    const body = tail.length > 0 ? tail.join('\n') : '（没有输出）';
    return `步骤「${label}」失败（${status}）。最后输出：\n${body}`;
}

/**
 * 跑一步 pip：按候选列表依次尝试索引源，第一个成功就返回。
 * 全部失败时返回最后一次的结果（调用方据此报错）。
 */
async function runPipWithFallback(
    onLog: PrepareLogger,
    label: string,
    exe: string,
    buildArgs: (index: string) => string[],
    timeoutMs: number,
    idleMs: number
): Promise<RunResult> {
    const indexes = resolvePipIndexes();
    let last: RunResult | null = null;

    for (let i = 0; i < indexes.length; i++) {
        const index = indexes[i];
        const suffix = indexes.length > 1 ? `（源 ${i + 1}/${indexes.length}）` : '';
        onLog(`🌐 ${label}${suffix} 使用索引源：${index}`);
        const result = await runStep(onLog, label + suffix, exe, buildArgs(index), timeoutMs, idleMs);
        if (result.ok) return result;

        last = result;
        if (i < indexes.length - 1) {
            onLog(`⚠️ 源不可用，换下一个：${indexes[i + 1]}`);
        }
    }

    return last ?? {ok: false, code: null, tail: ['没有可用的索引源'], timedOut: false};
}

/**
 * 基于本机 Python 创建/修复分析环境：
 * 1. 在可写位置建 venv（优先 `<exe>\runtime\venv`，不可写则 `<MusicBoxData>\runtime\venv`）；
 * 2. `pip install -r requirements-analysis.txt`；
 * 3. 重新探测并返回结论。
 *
 * 需要联网。调用方负责轮询/展示 `onLog` 的输出。
 */
export async function preparePythonEnvironment(onLog: PrepareLogger): Promise<PrepareResult> {
    const log: PrepareLogger = typeof onLog === 'function' ? onLog : () => undefined;
    let current = probePythonEnvironment({force: true});

    try {
        if (current.state === 'ready') {
            log(`✅ 分析环境已可用：Python ${current.version ?? '?'}（${sourceLabel(current.source)}）`);
            return {ok: true, message: current.details, report: current};
        }

        if (!current.basePython) {
            const message = current.state === 'too-old'
                ? `本机 Python 版本过低，无法用于分析。请安装 Python ${RECOMMENDED_PYTHON}`
                    + `（https://www.python.org/downloads/ ，安装时勾选 Add Python to PATH）后重试。`
                : `未检测到可用的 Python ${MIN_PYTHON[0]}.${MIN_PYTHON[1]}+。请先安装 Python `
                    + `${RECOMMENDED_PYTHON}（https://www.python.org/downloads/ ，安装时勾选 Add Python to PATH），`
                    + `然后点「准备分析环境」重试。`;
            log(`❌ ${message}`);
            return {ok: false, message, report: current};
        }

        if (!current.requirementsPath) {
            const message = `缺少分析依赖清单 ${REQUIREMENTS_FILENAME}，无法自动安装依赖。`
                + `请确认安装目录下有 analysis-runtime\\${REQUIREMENTS_FILENAME}，或重新安装完整版本。`;
            log(`❌ ${message}`);
            return {ok: false, message, report: current};
        }

        let layout: PortableLayout | null = null;
        try {
            layout = getPortableLayout();
        } catch {
            // 拿不到布局就让 chooseVenvDir 用 exe 同级推断
        }

        const target = chooseVenvDir(layout);
        if (!target.ok) {
            log(`❌ ${target.message}`);
            return {ok: false, message: target.message, report: current};
        }
        const venvDir = target.dir;
        const venvPython = path.join(venvDir, 'Scripts', 'python.exe');
        const basePython = current.basePython;
        const requirementsPath = current.requirementsPath;

        log(`🧪 基础 Python：${basePython}`);
        log(`📂 目标环境：${venvDir}`);
        log(`📋 依赖清单：${requirementsPath}`);

        // 复用已有 venv：慢网下一次装不完很常见，每次都删掉重建会让用户永远装不完。
        // 只有当目录存在但「不是 venv」或「解释器跑不起来」时才删除重建。
        let reuseVenv = false;
        if (fileExists(venvDir)) {
            if (isVenvDir(venvDir) && fileExists(venvPython)) {
                const check = await runCommand(venvPython, ['-c', 'import sys;print(sys.version.split()[0])'], 20_000);
                if (check.ok) {
                    reuseVenv = true;
                    log(`♻️ 复用已有 venv（跳过创建）：${venvDir}  Python ${check.tail[check.tail.length - 1] ?? ''}`);
                } else {
                    log('⚠️ 已有 venv 无法运行，将删除重建');
                }
            }
            if (!reuseVenv && isVenvDir(venvDir)) {
                log(`🗑️ 清理损坏的 venv：${venvDir}`);
                try {
                    fs.rmSync(venvDir, {recursive: true, force: true});
                } catch (error) {
                    const message = `删除旧环境失败：${error instanceof Error ? error.message : String(error)}。`
                        + `请关闭占用该目录的程序后重试。`;
                    log(`❌ ${message}`);
                    return {ok: false, message, report: current};
                }
            }
        }

        if (!reuseVenv) {
            const createVenv = await runStep(
                log,
                '创建 venv',
                basePython,
                ['-m', 'venv', venvDir],
                VENV_TIMEOUT_MS
            );
            if (!createVenv.ok) {
                const message = buildStepFailureMessage('创建 venv', createVenv);
                log(`❌ ${message}`);
                return {ok: false, message, report: probePythonEnvironment({force: true})};
            }
        }
        if (!fileExists(venvPython)) {
            const message = `venv 里没有找到解释器：${venvPython}。请检查磁盘权限后重试。`;
            log(`❌ ${message}`);
            return {ok: false, message, report: probePythonEnvironment({force: true})};
        }

        // pip 参数：慢网/抖动下多给几次重试，socket 超时放宽；
        // 真正的卡死由「空闲超时」判定（见 runCommand 的 idleMs），不再用总时长一刀切。
        const PIP_NET_ARGS = ['--retries', '10', '--timeout', '60', '--prefer-binary'];

        // ---------- 优先尝试离线安装（随包的 wheel 目录） ----------
        // 打包时可以把 wheel 一起带上（analysis-runtime\wheels），这样目标机器完全不用联网。
        // wheel 是按 Python 小版本绑定的（cp313），版本不匹配时 pip 会直接失败，于是回退在线安装。
        const wheelsDir = path.join(path.dirname(requirementsPath), 'wheels');
        const wheelCount = countWheels(wheelsDir);
        let installedOffline = false;
        if (wheelCount > 0) {
            log(`📦 检测到离线依赖包：${wheelCount} 个 wheel（${wheelsDir}）`);
            const offline = await runStep(
                log,
                '离线安装依赖',
                venvPython,
                ['-m', 'pip', 'install', '--no-index', '--find-links', wheelsDir,
                    '-r', requirementsPath, `torch==${TORCH_VERSION}`, '--prefer-binary'],
                PIP_TOTAL_TIMEOUT_MS,
                PIP_IDLE_TIMEOUT_MS
            );
            if (offline.ok) {
                installedOffline = true;
                log('✅ 离线安装完成（未联网）');
            } else {
                const reason = offline.timedOut ? '超时' : `退出码 ${offline.code ?? 'null'}`;
                log(`⚠️ 离线安装不可用（${reason}），回退在线安装。常见原因：本机 Python 版本与随包 wheel 的 ABI 不一致`);
            }
        }

        if (!installedOffline) {
            // 升级 pip 与分析依赖都走镜像（失败自动换源）
            const upgradePip = await runPipWithFallback(
                log,
                '升级 pip',
                venvPython,
                index => ['-m', 'pip', 'install', '--upgrade', 'pip', '--index-url', index, ...PIP_NET_ARGS],
                PIP_BOOTSTRAP_TIMEOUT_MS,
                PIP_BOOTSTRAP_IDLE_MS
            );
            if (!upgradePip.ok) {
                const message = buildStepFailureMessage('升级 pip', upgradePip);
                log(`❌ ${message}`);
                return {ok: false, message, report: probePythonEnvironment({force: true})};
            }

            // torch 单独走官方 CPU 索引（PyPI 上的 Windows torch 可能带 CUDA 依赖，体积翻几倍）
            const installTorch = await runStep(
                log,
                '安装 torch（CPU 版）',
                venvPython,
                ['-m', 'pip', 'install', `torch==${TORCH_VERSION}`, '--index-url', TORCH_CPU_INDEX, ...PIP_NET_ARGS],
                PIP_TOTAL_TIMEOUT_MS,
                PIP_IDLE_TIMEOUT_MS
            );
            if (!installTorch.ok) {
                const message = buildStepFailureMessage('安装 torch', installTorch);
                log(`❌ ${message}`);
                return {ok: false, message, report: probePythonEnvironment({force: true})};
            }

            const installRequirements = await runPipWithFallback(
                log,
                '安装分析依赖',
                venvPython,
                index => ['-m', 'pip', 'install', '-r', requirementsPath, '--index-url', index, ...PIP_NET_ARGS],
                PIP_TOTAL_TIMEOUT_MS,
                PIP_IDLE_TIMEOUT_MS
            );
            if (!installRequirements.ok) {
                const message = buildStepFailureMessage('安装分析依赖', installRequirements);
                log(`❌ ${message}`);
                return {ok: false, message, report: probePythonEnvironment({force: true})};
            }
        }

        invalidatePythonProbe();
        current = probePythonEnvironment({force: true});
        if (current.state === 'ready') {
            log(`✅ ${current.details}`);
            // 依赖已经装进 venv，随包的 wheel 不再需要，删掉省磁盘
            pruneBundledWheels(wheelsDir, log);
            return {ok: true, message: `${current.details}（位置：${venvDir}）`, report: current};
        }

        const message = `依赖安装完成，但环境仍不可用：${current.details}`;
        log(`⚠️ ${message}`);
        return {ok: false, message, report: current};
    } catch (error) {
        // 准备环境属于「用户点一下等等就好」的操作，任何意外都要折成结果对象，不要把异常抛给 IPC
        const reason = error instanceof Error ? error.message : String(error);
        const message = `准备分析环境时发生错误：${reason}`;
        log(`❌ ${message}`);
        return {ok: false, message, report: probePythonEnvironment({force: true})};
    }
}

/** 内部：用于准备环境时把子进程挂到调用方生命周期上（实现用） */
export type PythonChildProcess = ChildProcess;
