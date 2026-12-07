/**
 * 把 Python 分析流水线接进应用主进程。
 *
 * 分析本身仍然是 `analysis/run_analysis.py` + `_tools/export_radio_data.py`，
 * 这里只负责：定位代码根 → 探测 Python 环境 → 显式传参起子进程 → 收集日志 → 报状态。
 * 不把分析逻辑改写成 JS：模型推理依赖 torch，重写不现实。
 *
 * 路径来源全部收敛到 `core/PortablePaths`（便携布局的唯一事实来源），解释器结论交给
 * `analysis/PythonEnvironment`（环境探测的唯一事实来源）：
 * - 代码根：`layout.analysisRootCandidates` 顺序探测（判据：其下有 `analysis/run_analysis.py`），
 *   全都不命中才回退旧的 `resolveProjectRoot()`（保留 `MUSICBOX_PROJECT_ROOT` / `musicbox-root.txt` 兼容）。
 * - 解释器：`probePythonEnvironment()`（随包 venv → 数据目录 venv → `MUSICBOX_PYTHON` → 系统 Python），
 *   它同时给出「版本够不够 / 依赖缺不缺 / 能不能自动准备」的完整结论，比旧的
 *   「取第一个存在的候选」可靠——后者会把一个跑不起来的 venv 当成可用。
 * - 产物/模型缓存：`layout.analysisOutDir` / `layout.modelCacheDir`（可写），
 *   模型缓存为空时退回 `<代码根>/_models`（随包分发的只读模型，避免首次启动重新下载 589MB）。
 *
 * 关键约束：
 * 1. **所有落盘位置都通过命令行参数显式传给 Python**，不依赖脚本里的默认值
 *    （脚本默认值是相对工程根的 `out/`、`_models/`、`_upstream/.../data/radio`，正是「不可迁移」的根因）。
 * 2. **构造期不做环境探测**：`probePythonEnvironment()` 内部是同步 spawnSync，最坏 15s×候选数，
 *    放在构造函数里会直接拖慢应用启动。这里只在 `status()` / `available` / `start()` 首次用到时
 *    惰性探测（探测模块内部有缓存，空闲时重复调用很便宜）。
 */

import {EventEmitter} from 'events';
import {spawn} from 'child_process';
import {StringDecoder} from 'string_decoder';
import * as fs from 'fs';
import * as path from 'path';
import {getPortableLayout} from '../../core/PortablePaths';
import type {PortableLayout} from '../../core/PortablePaths';
import {invalidatePythonProbe, preparePythonEnvironment, probePythonEnvironment} from './PythonEnvironment';
import {readMusicFolderRoots} from './MusicFolderRoots';
import {CudaInstaller} from './CudaInstaller';
import type {CudaStatus} from './CudaInstaller';
import type {PythonEnvReport} from './PythonEnvironment';

export type AnalysisStage = 'idle' | 'preparing' | 'analyzing' | 'exporting' | 'done' | 'empty' | 'error';

export interface AnalysisStatus {
    running: boolean;
    stage: AnalysisStage;
    /** 0 表示还没开始，-1 表示被信号终止 */
    exitCode: number | null;
    /** 最近若干行日志（最新在末尾） */
    log: string[];
    root: string | null;
    message: string;
    /**
     * 本轮统计，来自 run_analysis.py 的统计行；还没输出或被跳过（曲库为空等）时为 null。
     * - discovered：扫描到的音频文件总数
     * - pending：本轮真正要分析的曲目数（= 需要重算的）
     * - skipped：命中增量判定、本次直接跳过复用的曲目数
     * 恒满足 discovered = pending + skipped（Python 侧 skipped 就是 discovered 减 pending）。
     */
    discovered: number | null;
    pending: number | null;
    skipped: number | null;
    /** 环境探测结论原文透传（渲染端据此展示状态/缺失依赖） */
    environment: PythonEnvReport;
    /** 快捷字段，等于 environment.canPrepare（渲染端少解一层） */
    canPrepare: boolean;
    /** 是否正在准备环境（安装依赖） */
    preparing: boolean;
}

const LOG_LIMIT = 200;

/**
 * run_analysis.py 统计行的解析正则：
 *   `[stats] 发现 380 首（增量），待分析 12 首，跳过 368 首`
 *
 * 兼容性取舍（宁可解析失败也不要解析错）：
 * - 括号/逗号全角、半角都接受（旧版/换排版都能读）；
 * - 不依赖 `[stats]` 前缀（旧构建没有它也能解析）；
 * - 三个字段必须按「发现 → 待分析 → 跳过」的顺序出现，缺一个就整行放弃。
 * 捕获组：1=discovered，2=mode 文案，3=pending，4=skipped。
 */
const STATS_LINE =
    /发现\s*(\d+)\s*首\s*[（(]\s*([^）)]*?)\s*[）)]\s*[，,]\s*待分析\s*(\d+)\s*首\s*[，,]\s*跳过\s*(\d+)\s*首/;

/** 统计三件套（未解析到前三个字段都是 null） */
interface AnalysisCounts {
    discovered: number | null;
    pending: number | null;
    skipped: number | null;
}

/** 统计的初始值 / 每轮复位值 */
function emptyStats(): AnalysisCounts {
    return {discovered: null, pending: null, skipped: null};
}

/**
 * 自己这份探测缓存的寿命。与 PythonEnvironment 内部缓存同量级：
 * 过期后空闲时重探一次，代价是毫秒级（工作正常的解释器只跑 `find_spec`）。
 */
const PROBE_TTL_MS = 60_000;

function looksLikeProjectRoot(dir: string): boolean {
    return (
        fs.existsSync(path.join(dir, 'analysis', 'run_analysis.py')) &&
        fs.existsSync(path.join(dir, '.venv', 'Scripts', 'python.exe'))
    );
}

export function resolveProjectRoot(appPath: string): string | null {
    const fromEnv = process.env.MUSICBOX_PROJECT_ROOT;
    if (fromEnv && looksLikeProjectRoot(fromEnv)) return fromEnv;

    // 打包版：允许在 exe 同目录放一个 musicbox-root.txt，写开发工程根路径
    try {
        const sibling = path.join(path.dirname(process.execPath), 'musicbox-root.txt');
        if (fs.existsSync(sibling)) {
            const firstLine = fs.readFileSync(sibling, 'utf8').split(/\r?\n/)[0].trim();
            if (firstLine && looksLikeProjectRoot(firstLine)) return firstLine;
        }
    } catch {
        // 读不到就继续常规搜索
    }

    // 依次试：显式传入的 app 目录、当前工作目录，各自向上找 6 级。
    // 开发布局下 app.getAppPath() 可能返回 dist/main，靠向上回溯才能摸到工程根。
    const searched: string[] = [];
    for (const start of [appPath, process.cwd()]) {
        let dir = path.resolve(start);
        for (let depth = 0; depth < 6; depth++) {
            searched.push(dir);
            if (looksLikeProjectRoot(dir)) return dir;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    console.warn('⚠️ 分析工程目录未找到，已搜索: ' + searched.join(' | '));
    return null;
}

/** 代码根判据：目录下存在 `analysis/run_analysis.py`（不再要求 .venv，Python 已单独探测） */
function hasRunAnalysisScript(dir: string): boolean {
    try {
        return fs.existsSync(path.join(dir, 'analysis', 'run_analysis.py'));
    } catch {
        return false;
    }
}

/**
 * 模型缓存里是否真的有可用的 HF 快照（`models--*\/snapshots/<rev>/`）。
 *
 * 不能只看「目录非空」：只有 `.locks` 之类残留时，强制离线反而会让
 * `from_pretrained` 直接失败（本地找不到、又不许联网）。
 */
function hasModelSnapshot(dir: string): boolean {
    try {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            if (!entry.isDirectory() || !entry.name.startsWith('models--')) continue;
            const snapshots = path.join(dir, entry.name, 'snapshots');
            if (fs.existsSync(snapshots) && fs.readdirSync(snapshots).length > 0) return true;
        }
    } catch {
        // 目录不存在 / 无权限 → 当作没有
    }
    return false;
}

/** 目录存在且有子项（用来判断模型缓存是不是空的） */
function dirHasEntries(dir: string): boolean {
    try {
        return fs.readdirSync(dir).length > 0;
    } catch {
        return false;
    }
}

/**
 * 按便携布局给出的候选顺序找代码根；全都不命中才回退旧的工程根搜索。
 * 导出出来是为了能用单进程 node 脚本直接自测这段纯逻辑。
 */
export function resolveAnalysisRoot(candidates: readonly string[], appPath: string): string | null {
    for (const candidate of candidates) {
        if (!candidate) continue;
        let resolved: string;
        try {
            resolved = path.resolve(candidate);
        } catch {
            continue;
        }
        if (hasRunAnalysisScript(resolved)) return resolved;
    }
    console.warn('⚠️ 便携候选目录里都没有 analysis/run_analysis.py，回退工程根搜索');
    return resolveProjectRoot(appPath);
}

/**
 * 模型缓存选择：
 * 1. 可写的 `<dataRoot>/models` 有内容就用它（用户已经下过模型）；
 * 2. 否则若 `<代码根>/_models` 有内容就用它（随包分发的只读模型，避免重复下载）；
 * 3. 都没有就仍然返回可写目录，让 Python 自己去下载。
 */
export function resolveModelCacheDir(primaryDir: string, analysisRoot: string): string {
    if (dirHasEntries(primaryDir)) return primaryDir;
    const bundled = path.join(analysisRoot, '_models');
    if (dirHasEntries(bundled)) return bundled;
    return primaryDir;
}

export class AnalysisRunner extends EventEmitter {
    readonly root: string | null;
    /** features.db 等分析产物的可写目录 */
    readonly outDir: string;
    /** 实际使用的 CLAP 模型缓存目录 */
    readonly modelCacheDir: string;
    private readonly layout: PortableLayout;
    private stage: AnalysisStage = 'idle';
    private exitCode: number | null = null;
    private message = '';
    private running = false;
    private preparing = false;
    private log: string[] = [];
    /** 本轮「发现 / 待分析 / 跳过」统计（从 Python 统计行解析，未开始解析前为 null） */
    private stats: AnalysisCounts = emptyStats();
    /** 最近一次环境探测结论（惰性填充；构造期不碰，避免阻塞启动） */
    private envReport: PythonEnvReport | null = null;
    /** 上面那份结论的探测时刻（ms），用于 TTL 判断 */
    private envStamp = 0;
    /** 上一次已写进日志的环境摘要，避免每次 status() 轮询都重复打印同一行 */
    private lastEnvLine = '';
    /** GPU 加速（CUDA）按需安装器：设置页那个按钮走这里 */
    private readonly cuda: CudaInstaller;

    /**
     * @param layout 便携布局；默认取已应用的布局（不依赖 `app.getAppPath()`）
     * @param fallbackAppPath 仅用于最后的工程根回溯搜索，默认当前工作目录
     */
    constructor(layout: PortableLayout = getPortableLayout(), fallbackAppPath: string = process.cwd()) {
        super();
        this.layout = layout;
        this.outDir = layout.analysisOutDir;
        this.root = resolveAnalysisRoot(layout.analysisRootCandidates, fallbackAppPath);
        this.modelCacheDir = this.root
            ? resolveModelCacheDir(layout.modelCacheDir, this.root)
            : layout.modelCacheDir;

        // pythonExe 走惰性探测（getter），安装器每次用时才取，避免构造期就 spawnSync
        this.cuda = new CudaInstaller(
            () => this.pythonExe,
            () => this.bundledWheelsDir()
        );
        // 装完/回滚完要作废环境探测缓存，否则状态栏还会显示旧的 CPU 版结论
        this.cuda.setOnFinished(() => invalidatePythonProbe());

        if (this.root) {
            console.log(`🧪 分析代码根: ${this.root}`);
        } else {
            console.warn('⚠️ 找不到分析代码根（缺少 analysis/run_analysis.py），分析功能不可用');
        }
        // Python 环境是同步探测（spawnSync），推迟到首次 status()/start()，否则会拖慢应用启动
        console.log('🧪 Python 环境将在首次查询状态时探测（惰性探测）');
        console.log(`🧪 分析产物目录: out=${this.outDir} db=${this.dbPath} modelCache=${this.modelCacheDir}`);
    }

    /**
     * 取环境结论。
     * - 没有缓存 → 必探（否则调用方拿到 null）；
     * - `force` → 无条件重探（用户点「检查环境」）；
     * - 缓存超过 TTL → 只在**空闲**时重探：分析/准备进行中的同步探测会把主进程卡住，
     *   状态轮询不能接受这种抖动。
     */
    private resolveEnvironment(force = false): PythonEnvReport {
        const now = Date.now();
        const expired = this.envReport === null || now - this.envStamp > PROBE_TTL_MS;
        const idle = !this.running && !this.preparing;
        if (force || this.envReport === null || (expired && idle)) {
            const report = probePythonEnvironment(force ? {force: true} : undefined);
            this.envReport = report;
            this.envStamp = now;
            this.logEnvironment(report);
            return report;
        }
        return this.envReport as PythonEnvReport;
    }

    /** 环境结论的一行摘要（日志/排障用） */
    private environmentLine(report: PythonEnvReport): string {
        return `🧪 Python 环境: ${report.state} ${report.version ?? '版本未知'} ${report.exe ?? '无解释器'}`;
    }

    /** 结论变化时才写日志：status() 会被高频轮询，同一结论重复刷屏没有价值 */
    private logEnvironment(report: PythonEnvReport): void {
        const line = this.environmentLine(report);
        if (line === this.lastEnvLine) return;
        this.lastEnvLine = line;
        this.pushLine(line);
    }

    /**
     * 当前选中的解释器。首次访问可能触发一次同步探测；业务代码优先读 `status().environment`。
     */
    get pythonExe(): string | null {
        return this.resolveEnvironment().exe;
    }

    /** 代码根存在且环境 ready 才算可用（`not-found` / `missing-packages` / `broken` 都不许跑） */
    get available(): boolean {
        if (this.root === null) return false;
        return this.resolveEnvironment().state === 'ready';
    }

    get dbPath(): string {
        return path.join(this.outDir, 'features.db');
    }

    status(): AnalysisStatus {
        const environment = this.resolveEnvironment();
        return {
            running: this.running,
            stage: this.stage,
            exitCode: this.exitCode,
            log: this.log.slice(-40),
            root: this.root,
            message: this.message,
            discovered: this.stats.discovered,
            pending: this.stats.pending,
            skipped: this.stats.skipped,
            environment,
            canPrepare: environment.canPrepare,
            preparing: this.preparing
        };
    }

    /**
     * 「检查环境」用：强制重探并同步进状态。
     * 不这么做的话，用户刚装好依赖，`status()` 还会在 TTL 内报旧结论。
     */
    refreshEnvironment(): PythonEnvReport {
        return this.resolveEnvironment(true);
    }

    /** 设置页「GPU 加速」一行的状态（显卡名 / torch 版本 / 是否可用 / 安装进度） */
    cudaStatus(): CudaStatus {
        return this.cuda.status();
    }

    /** 点「安装 GPU 加速」：同步返回是否已开始，进度靠 cudaStatus() 轮询 */
    installCuda(): {started: boolean; status: CudaStatus} {
        // 分析进行中不许换 torch：pip 会先卸载再安装，正在跑的子进程会直接崩
        if (this.running || this.preparing) {
            const status = this.cuda.status();
            return {
                started: false,
                status: {...status, state: 'error', message: '正在分析或准备环境，请等它结束后再安装 GPU 加速'}
            };
        }
        const started = this.cuda.start();
        return {started, status: this.cuda.status()};
    }

    /**
     * 点「取消安装」：立刻终止后台 pip 并回滚到 CPU 版 torch。
     *
     * 同步返回「这次取消是否被受理」，回滚可能几十秒，进度继续靠 cudaStatus() 轮询
     * （回滚期间 installing 仍为 true，界面显示「已取消，正在回滚…」）。
     */
    cancelCuda(): {cancelled: boolean; status: CudaStatus} {
        return this.cuda.cancel();
    }

    /** 随包 wheel 目录（回滚 CPU 版 torch 时用） */
    private bundledWheelsDir(): string | null {
        const root = this.root;
        if (!root) return null;
        const candidates = [
            path.join(root, '..', 'install-bundle', 'wheels'), // <app>\resources\install-bundle\wheels
            path.join(root, 'wheels'),                          // 旧布局：analysis-runtime\wheels
            path.join(root, '..', '..', '_tools', 'analysis-wheels') // 开发树
        ];
        for (const candidate of candidates) {
            if (dirHasEntries(candidate)) return path.resolve(candidate);
        }
        return null;
    }

    /** 启动一次完整分析；已在运行/准备、代码根缺失或环境未就绪时返回 false */
    start(): boolean {
        // 准备环境期间不许开分析：两者都要动同一个 venv，并行只会互相踩
        if (this.running || this.preparing) return false;

        // 正在换 torch（安装 GPU 加速）时也不能开始分析
        if (this.cuda.busy) {
            const cuda = this.cuda.status();
            this.stage = 'error';
            // 回滚阶段（取消后 / 安装失败后）与正常安装要分开说，否则用户会以为取消没生效
            this.message = cuda.phase === 'rolling-back'
                ? '正在回滚 GPU 加速依赖（换回 CPU 版 torch），请等回滚结束后再分析'
                : '正在安装 GPU 加速依赖（会替换 torch），请等安装结束后再分析';
            this.pushLine(`[warn] ${this.message}`);
            return false;
        }

        if (!this.root) {
            this.stage = 'error';
            this.message = '找不到分析代码根（缺少 analysis/run_analysis.py）';
            this.pushLine(`[error] ${this.message}`);
            return false;
        }

        const environment = this.resolveEnvironment();
        if (environment.state !== 'ready' || !environment.exe) {
            // details 是 PythonEnvironment 给出的中文结论（含「缺什么 / 怎么修」），比这里另拼一句
            // 「找不到 Python」有用得多——缺依赖、版本过低、venv 损坏都会走到这里。
            this.stage = 'error';
            this.message = environment.details;
            this.pushLine(`[error] ${this.message}`);
            return false;
        }

        this.running = true;
        this.exitCode = null;
        this.log = [];
        // 清掉上一轮的数字：否则用户点新一次分析、统计行还没到，界面会先显示旧值
        this.stats = emptyStats();
        this.message = '';
        // 每轮分析的第一行：日志里能直接看出本次用的是哪个解释器
        this.lastEnvLine = this.environmentLine(environment);
        this.pushLine(this.lastEnvLine);
        void this.runPipeline(environment.exe);
        return true;
    }

    /**
     * 开始准备分析环境：同步返回是否已启动，真正的进度靠 `status()` 轮询。
     * 结束时（成功或失败）都会 emit('finished')，复用 Application 里「重新加载电台」的监听。
     */
    prepare(): boolean {
        if (this.running || this.preparing) return false;

        // CUDA 安装/回滚期间不许准备环境：两者都会跑 pip 改同一个 site-packages
        if (this.cuda.busy) {
            this.stage = 'error';
            this.message = '正在安装或回滚 GPU 加速依赖，请等它结束后再准备环境';
            this.pushLine(`[warn] ${this.message}`);
            return false;
        }

        // 先拿到「从什么状态开始修」的结论；这一步的同步探测发生在用户点击的那一帧，可以接受
        this.resolveEnvironment();
        this.preparing = true;
        this.stage = 'preparing';
        this.exitCode = null;
        this.message = '';
        this.pushLine('🔄 开始准备分析环境（首次需要联网下载依赖，可能要几分钟）');
        this.emit('stage', this.stage);
        void this.runPrepare();
        return true;
    }

    private async runPrepare(): Promise<void> {
        try {
            const result = await preparePythonEnvironment((line) => {
                // 安装进度逐行透传到 UI，同时把阶段钉在 preparing（避免被别的状态覆盖）
                if (this.stage !== 'preparing') {
                    this.stage = 'preparing';
                    this.emit('stage', this.stage);
                }
                this.pushLine(line);
            });

            // 安装会改变解释器状态：全局缓存作废；直接把 prepare 自己的结论拿来用，省一次探测
            invalidatePythonProbe();
            this.envReport = result.report;
            this.envStamp = Date.now();
            this.lastEnvLine = '';
            this.logEnvironment(result.report);

            this.message = result.ok ? '分析环境已就绪' : result.message;
            this.stage = result.ok ? 'idle' : 'error';
            this.pushLine(result.ok ? `✅ ${this.message}` : `[error] ${this.message}`);
            console.log(`🧪 分析环境准备结束: ok=${result.ok} ${this.message}`);
        } catch (error) {
            this.stage = 'error';
            this.message = error instanceof Error ? error.message : String(error);
            this.pushLine(`[exception] ${this.message}`);
        } finally {
            this.preparing = false;
            this.emit('finished', this.status());
        }
    }

    private pushLine(line: string): void {
        const text = line.replace(/\r$/, '');
        if (!text) return;
        this.log.push(text);
        if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
        this.applyStatsLine(text);
        this.emit('line', text);
    }

    /**
     * 从 Python 输出里认出「发现 / 待分析 / 跳过」统计行并记下来。
     * 认不出就保持原值（null），绝不因为解析失败去猜数字——显示「不知道」比显示错的强。
     */
    private applyStatsLine(line: string): void {
        // 先用关键词做廉价过滤：整段日志里只有统计行同时含「待分析」和「跳过」，
        // 收尾行「完成：新增 0，跳过 1…」不含前者，不会误入正则
        if (!line.includes('待分析') || !line.includes('跳过')) return;
        const matched = STATS_LINE.exec(line);
        if (!matched) return;
        const discovered = Number(matched[1]);
        const pending = Number(matched[3]);
        const skipped = Number(matched[4]);
        if (!Number.isFinite(discovered) || !Number.isFinite(pending) || !Number.isFinite(skipped)) return;
        this.stats = {discovered, pending, skipped};
    }

    /**
     * 完成文案。核心诉求：用户点完「分析曲库」要能一眼看出本次到底分析了多少、
     * 有多少是复用的旧结果——否则「看着日志刷了很久」就会被理解成「每次都全量重算」。
     */
    private doneMessage(): string {
        const {discovered, pending, skipped} = this.stats;
        if (discovered === null || pending === null || skipped === null) {
            // 没拿到统计（Python 版本较旧 / 输出被截断）：退回原来的说法，不要瞎编数字
            return '分析完成';
        }
        if (pending === 0) {
            return `曲库已全部分析（${discovered} 首），本次无需重算（跳过 ${skipped} 首）`;
        }
        return `分析完成：本次重算 ${pending} 首，跳过 ${skipped} 首（共 ${discovered} 首）`;
    }

    private pythonEnv(): NodeJS.ProcessEnv {
        const root = this.root as string;
        // 模型已经在本地（随包 _models 或用户下过的 models）时强制 HuggingFace 离线。
        // 为什么必须这么做：huggingface_hub 在 local_files_only=False 时会对每个权重文件
        // 发一次 HEAD 去校验 etag；网络不通（或被墙）就进入 5 次指数退避重试
        // （1+2+4+8+8 秒/文件），model.safetensors 与 index.json 各来一轮就是好几分钟，
        // 这段时间 CPU/GPU 全空闲，日志里只剩「连接主机失败」——用户看到的就是"分析很慢"。
        const modelReady = hasModelSnapshot(this.modelCacheDir);
        return {
            ...process.env,
            PYTHONPATH: [root, path.join(root, '_tools')].join(path.delimiter),
            PYTHONIOENCODING: 'utf-8',
            PYTHONUNBUFFERED: '1',
            HF_HUB_DISABLE_TELEMETRY: '1',
            ...(modelReady ? {HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1'} : {})
        };
    }

    /** 执行一个 Python 步骤；`args` 里只放显式参数，脚本路径单独传 */
    private runStep(python: string, scriptPath: string, args: string[]): Promise<number> {
        return new Promise((resolve) => {
            const argv = [scriptPath, ...args];
            this.pushLine(`$ ${python} ${argv.join(' ')}`);

            let settled = false;
            const finish = (code: number): void => {
                if (settled) return;
                settled = true;
                resolve(code);
            };

            const child = spawn(python, argv, {
                cwd: this.root as string,
                env: this.pythonEnv(),
                windowsHide: true
            });

            // 按「行」而不是按「块」处理输出：一个 stdout 分块可能只含半行，
            // 也可能在中文 UTF-8 多字节处断开（StringDecoder 负责把半个汉字拼回来）。
            // 不这么做的话，统计行会有概率被切成两半，解析就没了。
            const decoder = new StringDecoder('utf-8');
            let buffered = '';
            const drain = (text: string, flush: boolean): void => {
                buffered += text;
                const parts = buffered.split('\n');
                if (!flush) buffered = parts.pop() ?? '';
                else buffered = '';
                for (const line of parts) this.pushLine(line);
            };

            const handle = (chunk: Buffer): void => drain(decoder.write(chunk), false);
            child.stdout.on('data', handle);
            child.stderr.on('data', handle);
            child.on('error', (error) => {
                this.pushLine(`[spawn error] ${error.message}`);
                finish(-1);
            });
            child.on('close', (code) => {
                // 最后一截没有换行结尾的残留也要吐出来（Python 异常栈末尾就是这种）
                drain(decoder.end(), true);
                finish(code ?? -1);
            });
        });
    }

    /** @param python 本轮分析使用的解释器（start() 已从环境结论里取到，避免中途环境变化换了 exe） */
    private async runPipeline(python: string): Promise<void> {
        const root = this.root as string;
        try {
            this.stage = 'analyzing';
            this.emit('stage', this.stage);
            // 曲库根目录由主进程解析后显式传给 Python。
            // Python 侧的 DEFAULT_ROOTS 曾经写死开发商机器路径，换一台电脑必然扫不到任何文件，
            // 于是「明明有歌」也报「曲库为空」——这条数据以前从未跨过主进程→Python 的边界。
            const folders = readMusicFolderRoots(this.musicSettingsFile());
            for (const bad of folders.missing) {
                this.pushLine(`[warn] 曲库目录不可用：${bad.path}（${bad.reason}）`);
            }
            if (folders.roots.length === 0) {
                // 真·没配曲库：不启子进程。绝不能传空的 --roots：
                // argparse 参数错误本身也返回 2，会被误读成「曲库为空」。
                this.exitCode = 0;
                this.stage = 'empty';
                // no-file 是「全新安装、还没添加过音乐文件夹」，不是读取失败：
                // 之前把它归到失败分支，用户会看到「请检查网络盘是否已连接」这种误导提示。
                this.message = (folders.source === 'ok' || folders.source === 'empty' || folders.source === 'no-file')
                    ? '还没有可用的音乐文件夹：请先在主页或设置里添加音乐目录，等扫描完成后再次分析'
                    : `音乐文件夹设置读取失败（${folders.settingsFile}），请检查目录是否存在、网络盘是否已连接`;
                this.pushLine(`ℹ️ ${this.message}`);
                return;
            }
            this.pushLine(`🎵 曲库根目录 ${folders.roots.length} 个：${folders.roots.join(' | ')}`);

            const analyzeCode = await this.runStep(python, path.join(root, 'analysis', 'run_analysis.py'), [
                '--out', this.outDir,
                '--db', this.dbPath,
                '--model-cache', this.modelCacheDir,
                // 数组展开即可：spawn 不走 shell，含空格/中文/UNC 的路径不需要手工加引号
                '--roots', ...folders.roots
            ]);
            // 2 = 曲库为空。此时目录是我们自己传进去的，提示要带上目录清单，
            // 用户才知道该去检查哪几个文件夹，而不是笼统的「请先添加音乐文件夹」。
            if (analyzeCode === 2) {
                this.exitCode = 0;
                this.stage = 'empty';
                const list = folders.roots.join('、');
                this.message = folders.missing.length > 0
                    ? `没有找到可分析的音频文件：${folders.missing.length} 个目录不可用，其余目录（${list}）里也没有受支持的音频`
                    : `曲库为空：已配置的 ${folders.roots.length} 个目录（${list}）里没有找到受支持的音频文件`;
                this.pushLine(`ℹ️ ${this.message}`);
                return;
            }
            if (analyzeCode !== 0) {
                // 分析失败不影响已分析的结果导出：先记日志，继续尝试导出
                this.pushLine(`[warn] run_analysis.py 退出码 ${analyzeCode}，继续导出已有结果`);
            }

            this.stage = 'exporting';
            this.emit('stage', this.stage);
            const exportCode = await this.runStep(python, path.join(root, '_tools', 'export_radio_data.py'), [
                '--db', this.dbPath,
                // 导出固定写到 <dataRoot>\data\radio，与 PortablePaths 的 radioDir 保持一致
                '--app-dir', this.radioAppDir()
            ]);

            this.exitCode = exportCode;
            // 顺序很重要：先判 3（有文件但一首都没成功）。导出脚本只要库里有历史 ok 行就会返回 0，
            // 先判 exportCode===0 会把「全部分析失败」显示成「分析完成」。
            if (analyzeCode === 3) {
                this.stage = 'error';
                this.message = '所有曲目都分析失败了（失败原因见 failures.jsonl）';
            } else if (exportCode === 0) {
                this.stage = 'done';
                this.message = this.doneMessage();
            } else {
                this.stage = 'error';
                this.message = `导出失败（退出码 ${exportCode}）`;
            }
        } catch (error) {
            this.stage = 'error';
            this.message = error instanceof Error ? error.message : String(error);
            this.pushLine(`[exception] ${this.message}`);
        } finally {
            this.running = false;
            // 不在这里强制重探：status() 里那次同步探测会把 finished 事件拖后十几秒，
            // 环境变化由 TTL 过期后的空闲重探 / 用户点「检查环境」兜住
            this.emit('finished', this.status());
            console.log(`🧪 分析流水线结束: ${this.stage} ${this.message}`);
        }
    }

    /**
     * 曲库设置文件：与 SettingsController 写入的是同一个文件。
     * 用 layout.userDataDir 而不是 app.getPath('userData')，保证与便携布局同源。
     */
    private musicSettingsFile(): string {
        return path.join(this.layout.userDataDir, 'music-folders-settings.json');
    }

    /** `--app-dir` 的取值：导出脚本会拼 `<app-dir>/data/radio`，所以要传数据根上一级 */
    private radioAppDir(): string {
        // radioDir = <dataRoot>/data/radio → 取两级父目录，保证导出位置与 PortablePaths 的 radioDir 一致
        return path.dirname(path.dirname(this.layout.radioDir));
    }
}
