/**
 * 「GPU 加速（CUDA）」的按需安装器。
 *
 * 为什么不在安装向导里做：
 * CUDA 版 torch 解压后 4.3 GB（CPU 版只有 514 MB），wheel 本体 ~2.4 GB，
 * 而 NSIS 单文件上限是 2 GB —— 塞不进主安装包。放进向导又会让装/更新都多等一截
 * 十几分钟的下载。所以改成设置里的一个按钮：用户点了才下，后台静默进行。
 *
 * 设计要点：
 * 1. **不阻塞 UI**：install() 立刻返回，进度靠 status() 轮询。
 * 2. **失败必须回滚**：pip 换 torch 是原地覆盖，下载/安装失败会留下半个 torch，
 *    分析直接不可用。所以失败时用随包的 CPU wheel 强制重装回原样。
 * 3. **先探硬件**：没有 NVIDIA 显卡（或 nvidia-smi 不在）就不显示/禁用按钮。
 * 4. **同版本换构建**：只把 `torch==X+cpu` 换成 `torch==X+cuXXX`，不跨大版本，
 *    避免连带升级 transformers/numpy 把已装环境搅乱。
 */

import {spawn, spawnSync} from 'child_process';
import type {ChildProcess} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type CudaState = 'unknown' | 'no-gpu' | 'not-installed' | 'installing' | 'ready' | 'error';

export interface CudaStatus {
    state: CudaState;
    /** nvidia-smi 报告的显卡名；没检测到为 null */
    gpuName: string | null;
    /** 当前 runtime 里的 torch 版本，如 2.15.0+cpu */
    torchVersion: string | null;
    /** torch.cuda.is_available() */
    cudaAvailable: boolean;
    /** 给界面直接显示的一句话 */
    message: string;
    /** 最近若干行安装日志（最新在末尾） */
    log: string[];
    /** 当前阶段描述，如「下载 CUDA 版 torch（约 2.4 GB）」 */
    stage: string;
    /** 是否正在安装 */
    installing: boolean;
    /** 是否正在执行用户取消（含随后的回滚）：此时 installing 仍为 true，但按钮要显示「正在取消…」 */
    cancelling: boolean;
    /**
     * 当前处于哪个阶段。
     *
     * - `installing`：下载/安装 CUDA 版，点「取消」有效；
     * - `rolling-back`：正在卸载 CUDA 版并装回 CPU 版，**不可中断**（再杀一次会留下半装 torch），
     *   界面上按钮应显示「正在回滚…」并禁用。
     *
     * 只靠 `cancelling` 分不出来：安装失败后的自动回滚里 cancelling 是 false，
     * 界面却仍要显示「回滚中、不可取消」。
     */
    /** downloading = 正在下载（取消零代价）；installing = 正在解包（取消要回滚） */
    phase: 'idle' | 'downloading' | 'installing' | 'rolling-back';
    /** 运行时所在磁盘剩余空间（GB） */
    diskFreeGb: number | null;
}

/** py 侧探测脚本：只读 torch 版本与 cuda 可用性，不 import 其它重包 */
const PROBE_SCRIPT = [
    'import json,sys',
    'try:',
    '    import torch',
    '    print(json.dumps({"ok": True, "version": torch.__version__, "cuda": bool(torch.cuda.is_available())}))',
    'except Exception as exc:',
    '    print(json.dumps({"ok": False, "error": type(exc).__name__ + ": " + str(exc)}))'
].join('\n');

/** 下载源：官方 pytorch 索引 + 两个国内镜像（国内拿 CUDA wheel 常走这两个） */
const DEFAULT_INDEXES = [
    'https://download.pytorch.org/whl/cu128',
    'https://mirror.sjtu.edu.cn/pytorch-wheels/cu128',
    'https://mirrors.aliyun.com/pytorch-wheels/cu128'
];

const LOG_LIMIT = 120;
/** pip 空闲超时：连续这么久没有新输出就判死（下载慢但仍在动，不算超时） */
const IDLE_TIMEOUT_MS = 5 * 60_000;
/** 硬上限，避免某天 pip 卡在奇怪状态永远不结束 */
const HARD_TIMEOUT_MS = 3 * 60 * 60_000;
/**
 * 回滚（卸载 CUDA 版 + 装回 CPU 版）单独的空闲超时。
 *
 * 为什么不能沿用 5 分钟：回滚没有「下载慢」这个正当理由，它只是在换包。
 * Windows 上卸载 4.3 GB / 1.3 万个文件时，文件被占用或杀软逐个扫描，
 * pip 会长时间一声不吭（进度条也被打断），5 分钟甚至 3 小时都在「假死」，
 * 用户看到的就是「正在取消…永不结束」。回滚阶段 2 分钟没输出就该判失败、
 * 进入可操作的 error 态，而不是继续挂着。
 */
// pip uninstall 删 4.3 GB / 1.3 万文件时基本不打印进度，2 分钟太短会被误杀在
// 「CUDA 版已删、CPU 版没装回」的窗口，所以给 5 分钟。（复核 agent 建议项）
const ROLLBACK_IDLE_TIMEOUT_MS = 5 * 60_000;
/** 回滚硬上限：只换包，一刻钟还没完一定是被锁文件/磁盘故障卡住了 */
const ROLLBACK_HARD_TIMEOUT_MS = 15 * 60_000;
/** watchdog 巡检间隔（越短，「取消」后杀进程的响应越快） */
// 本地安装（解包 4.3 GB）没有网络进度，pip 只在结束时说话，给足 10 分钟
const INSTALL_IDLE_TIMEOUT_MS = 10 * 60_000;
const INSTALL_HARD_TIMEOUT_MS = 30 * 60_000;

const WATCHDOG_TICK_MS = 5_000;
/**
 * kill 之后等 close 的宽限期。
 *
 * taskkill /T /F 收掉进程树后，Node 的 'close' 事件依赖所有 stdio 句柄关闭：
 * pip 拉起来的孙子进程若没被收干净、或句柄被别处复制，close 可能永远不来。
 * 所以 kill 后必须自己定时强制结算，不能只等 idle 超时。
 */
const KILL_GRACE_MS = 8_000;
/** 回滚期间的阶段心跳间隔：让「已等待 N 秒」持续刷新，避免界面看起来死住 */
const ROLLBACK_HEARTBEAT_MS = 5_000;
/** 安装 CUDA 版 torch 需要的最小剩余空间（下载 2.4 GB + 解压 4.3 GB + 余量） */
const REQUIRED_FREE_GB = 8;
/** pip 因用户取消而结束时 pipInstall 返回的码（与超时的 -1、失败的其它非 0 区分） */
const CANCELLED_EXIT = -2;
/** 取消/回滚的结论在状态里保留多久（ms）：期间 status() 不拿「当前是 CPU 版 torch」覆盖它 */
const CANCEL_NOTICE_TTL_MS = 120_000;

interface ProbeResult {
    ok: boolean;
    version?: string;
    cuda?: boolean;
    error?: string;
}

/** 取消/回滚结论的短期保留，避免下一次轮询就把它覆盖掉 */
interface StateNotice {
    state: CudaState;
    message: string;
    until: number;
}

/** 单轮 pip 的运行策略：不同阶段该等多久、要不要按「卸载/装回」推进文案 */
interface PipOptions {
    /** 连续多久没有新输出就判死；缺省用 IDLE_TIMEOUT_MS */
    idleTimeoutMs?: number;
    /** 整轮硬上限；缺省用 HARD_TIMEOUT_MS */
    hardTimeoutMs?: number;
    /** 回滚那一轮：输出按「卸载 CUDA 版 / 装回 CPU 版」推进 stage，并带「已等待 N 秒」心跳 */
    rollback?: boolean;
}

/** 用户主动取消的内部信号：与「所有源都失败」的失败回滚必须分开处理 */
class CudaCancelledError extends Error {
    constructor() {
        super('用户取消了 GPU 加速安装');
        this.name = 'CudaCancelledError';
    }
}

/**
 * 把 `2.15.0+cpu` 拆成底座版本 `2.15.0`（换 CUDA 构建时只换本地标签部分）。
 *
 * Args:
 *     version: torch.__version__ 原值。
 *
 * Returns:
 *     不含 `+xxx` 的版本号；解析不出来时原样返回。
 */
function baseVersion(version: string | null | undefined): string | null {
    if (!version) return null;
    const cleaned = version.split('+')[0].trim();
    return /^\d+\.\d+(\.\d+)?/.test(cleaned) ? cleaned : null;
}

export class CudaInstaller {
    private readonly getPython: () => string | null;
    /** 随包的 wheel 目录（回滚 CPU torch 时要用） */
    private readonly getWheelsDir: () => string | null;

    private state: CudaState = 'unknown';
    private message = '';
    private stage = '';
    private installing = false;
    private log: string[] = [];
    private gpuName: string | null = null;
    private probe: ProbeResult | null = null;
    private probeStamp = 0;
    private lastProgressAt = 0;
    /** 当前正在跑的 pip 进程（取消时要立刻杀掉；pip 还会再拉子进程，故另有 killChildTree） */
    private child: ChildProcess | null = null;
    /** 用户点了取消：只对「安装那一轮 pip」生效，回滚那一轮不能再被它杀掉 */
    private cancelRequested = false;
    /** 「取消流程」整体是否在进行（含随后的回滚），给界面区分「取消」与「正在取消」 */
    private cancelling = false;
    /** 安装流程所处的阶段：rolling-back 期间不允许再次取消（杀掉回滚只会留下半个 torch） */
    private phase: 'idle' | 'downloading' | 'installing' | 'rolling-back' = 'idle';
    /** 取消/回滚结论的短期保留 */
    private notice: StateNotice | null = null;
    /** 是否已经开始改动 site-packages（决定取消时要不要回滚） */
    private envTouched = false;
    /** 下载缓存目录（两段式安装的第一段落地位置） */
    private downloadDir: string | null = null;
    /** 安装结束（成功或回滚完）时通知外部，让 PythonEnvironment 的探测缓存失效 */
    private onFinished: (() => void) | null = null;

    constructor(getPython: () => string | null, getWheelsDir: () => string | null) {
        this.getPython = getPython;
        this.getWheelsDir = getWheelsDir;
    }

    /** 是否正在安装（分析流程要用它挡住并发） */
    get busy(): boolean {
        return this.installing;
    }

    /** 注册「安装结束」回调（AnalysisRunner 用它作废环境探测缓存） */
    setOnFinished(callback: () => void): void {
        this.onFinished = callback;
    }

    /** 探测显卡名字（nvidia-smi）。结果缓存，避免每次打开设置都 spawn 一次 */
    private detectGpu(): string | null {
        if (this.gpuName !== null) return this.gpuName;
        try {
            const result = spawnSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
                encoding: 'utf8',
                timeout: 8000,
                windowsHide: true
            });
            const line = (result.stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
            this.gpuName = line || '';
        } catch {
            this.gpuName = '';
        }
        return this.gpuName;
    }

    /** 重新探测 torch 版本 / cuda 可用性（TTL 外的 status() 会调它） */
    private refreshProbe(force = false): ProbeResult {
        const now = Date.now();
        if (!force && this.probe && now - this.probeStamp < 30_000) return this.probe;

        const python = this.getPython();
        this.probeStamp = now;
        if (!python) {
            this.probe = {ok: false, error: '找不到分析用的 Python 解释器'};
            return this.probe;
        }
        try {
            const result = spawnSync(python, ['-c', PROBE_SCRIPT], {
                encoding: 'utf8',
                timeout: 20_000,
                windowsHide: true,
                env: {...process.env, PYTHONIOENCODING: 'utf-8'}
            });
            const raw = (result.stdout || '').trim();
            const parsed = raw ? (JSON.parse(raw) as ProbeResult) : null;
            this.probe = parsed ?? {ok: false, error: (result.stderr || 'torch 探测无输出').slice(-400)};
        } catch (error) {
            this.probe = {ok: false, error: error instanceof Error ? error.message : String(error)};
        }
        return this.probe;
    }

    /** 磁盘剩余空间（GB），探测失败返回 null */
    private diskFreeGb(): number | null {
        const python = this.getPython();
        if (!python) return null;
        try {
            const stats = fs.statfsSync(path.dirname(python));
            return (stats.bavail * stats.bsize) / 1024 ** 3;
        } catch {
            return null;
        }
    }

    status(): CudaStatus {
        const gpu = this.detectGpu();
        if (this.installing) {
            return this.snapshot('installing');
        }
        if (!gpu) {
            this.state = 'no-gpu';
            this.message = '未检测到 NVIDIA 显卡，GPU 加速不可用（分析将继续使用 CPU）';
            return this.snapshot('no-gpu');
        }

        const probe = this.refreshProbe();
        if (!probe.ok) {
            this.state = 'error';
            this.message = `探测 Python 环境失败：${probe.error ?? '未知错误'}`;
        } else if (probe.cuda) {
            this.state = 'ready';
            this.message = `GPU 加速已就绪：${gpu}（torch ${probe.version}）`;
        } else {
            this.state = 'not-installed';
            this.message = `检测到 ${gpu}，但当前是 CPU 版 torch（${probe.version ?? '未知'}）`;
        }
        // 刚取消/回滚完的一句话要留住一会儿：上面那几句是按当前 torch 重算的，
        // 不兜住的话「已取消，已回滚到 CPU 版 torch」会被「当前是 CPU 版 torch」立刻顶掉
        if (this.notice) {
            if (Date.now() < this.notice.until) {
                this.state = this.notice.state;
                this.message = this.notice.message;
            } else {
                this.notice = null;
            }
        }
        return this.snapshot(this.state);
    }

    private snapshot(state: CudaState): CudaStatus {
        const probe = this.probe;
        return {
            state,
            gpuName: this.gpuName || null,
            torchVersion: probe?.version ?? null,
            cudaAvailable: Boolean(probe?.cuda),
            message: this.message,
            // 最后 20 行：取消/回滚的 pip 输出也走 push()，因此结论阶段仍能看到卸载/装回的尾巴
            log: this.log.slice(-20),
            stage: this.stage,
            installing: this.installing,
            cancelling: this.cancelling,
            phase: this.phase,
            diskFreeGb: this.diskFreeGb()
        };
    }

    /** 记下「取消/回滚」的结论，让它在 TTL 内不被常规状态覆盖 */
    private setNotice(state: CudaState, message: string): void {
        this.notice = {state, message, until: Date.now() + CANCEL_NOTICE_TTL_MS};
    }

    private push(line: string): void {
        const text = line.replace(/\r$/, '');
        if (!text.trim()) return;
        this.log.push(text);
        if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
        this.lastProgressAt = Date.now();
        this.applyStageFromPip(text);
    }

    /** 只写日志、不重置空闲计时的心跳行（「还在动但 pip 没输出」用） */
    private note(line: string): void {
        const text = line.replace(/\r$/, '');
        if (!text.trim()) return;
        this.log.push(text);
        if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    }

    /**
     * 按 pip 输出推进阶段文案。
     *
     * 关键点：**回滚阶段也要推进**。以前 `cancelling` 一置位就直接 return，
     * 于是整个回滚（卸载 1.3 万个文件 + 装回）期间界面永远停在「正在取消安装…」，
     * 用户看到的就是「永不结束」。现在按 phase 分流：
     * - installing：下载/安装（取消后不再被被杀进程的尾巴输出拽回旧文案）；
     * - rolling-back：卸载 / 装回 / 校验三类文案。
     */
    private applyStageFromPip(text: string): void {
        if (this.phase === 'rolling-back') {
            if (/Successfully installed/i.test(text)) {
                this.stage = '回滚完成，正在校验 torch…';
            } else if (/Installing collected packages|Processing .*\.whl/i.test(text)) {
                this.stage = '正在装回 CPU 版 torch…';
            } else if (/Uninstalling|Found existing installation|Attempting uninstall/i.test(text)) {
                this.stage = '正在卸载 CUDA 版 torch（要删上万个文件，可能要几分钟）…';
            }
            return;
        }
        // 取消已请求但还没进回滚：跳过被杀进程的尾巴输出，避免阶段被拽回「正在下载」
        if (this.cancelling) return;

        if (this.phase === 'downloading') {
            if (/Downloading|Collecting|Starting new HTTPS connection/i.test(text)) {
                this.stage = '正在下载 CUDA 版 torch（约 2.4 GB；此阶段取消不会改动现有分析环境）';
            }
            return;
        }
        if (this.phase !== 'installing') return;

        if (/Installing collected packages|Processing .*\.whl/i.test(text)) {
            this.stage = '正在安装 CUDA 版 torch（本地解包约 4.3 GB；此时取消会回滚到 CPU 版）';
        } else if (/Successfully installed/i.test(text)) {
            this.stage = '安装完成，正在校验…';
        }
    }

    /**
     * 开始安装 CUDA 版 torch：同步返回是否已启动，进度看 status()。
     *
     * Returns:
     *     true 表示已开始（或已经在装）；false 表示环境不满足（没显卡/没解释器/空间不足/正在分析）。
     */
    start(): boolean {
        if (this.installing) return true;

        const gpu = this.detectGpu();
        if (!gpu) {
            this.state = 'no-gpu';
            this.message = '未检测到 NVIDIA 显卡，无法安装 GPU 加速';
            return false;
        }

        const python = this.getPython();
        if (!python) {
            this.setNotice('error', '找不到分析用的 Python 解释器，请先在应用里准备分析环境');
            return false;
        }

        const free = this.diskFreeGb();
        if (free !== null && free < REQUIRED_FREE_GB) {
            this.setNotice('error', `磁盘空间不足：需要约 ${REQUIRED_FREE_GB} GB，当前只剩 ${free.toFixed(1)} GB`);
            return false;
        }

        const probe = this.refreshProbe(true);
        if (probe.ok && probe.cuda) {
            this.state = 'ready';
            this.message = `GPU 加速已就绪：${gpu}（torch ${probe.version}）`;
            return false;
        }

        this.installing = true;
        this.state = 'installing';
        this.stage = '准备安装…';
        this.message = `正在为 ${gpu} 安装 CUDA 版 torch`;
        this.log = [];
        this.lastProgressAt = Date.now();
        // 新一轮安装：把上一轮取消/回滚残留的标记与结论全部清掉
        this.child = null;
        this.cancelRequested = false;
        this.cancelling = false;
        this.phase = 'installing';
        this.notice = null;
        void this.runInstall(python, probe.version ?? null);
        return true;
    }

    /**
     * 用户点「取消安装」：立刻终止正在跑的 pip 进程树，随后回滚到 CPU 版 torch。
     *
     * 为什么要回滚：pip 换 torch 是「先卸载再安装」，取消点可能正好落在旧 torch 已删、
     * 新 torch 还没装好的窗口里，此时分析会因为 import torch 失败整条挂掉。
     *
     * Returns:
     *     cancelled=true 表示这次调用被受理（已开始终止/回滚）；false 表示当前没有可取消的
     *     安装（不在安装中、已在取消中、或安装已失败正在回滚）。重复调用不会重复杀进程。
     */
    cancel(): {cancelled: boolean; status: CudaStatus} {
        if (!this.installing) {
            return {cancelled: false, status: this.status()};
        }
        // 失败回落 / 取消回落都在跑：再杀一次只会把 torch 留在半装状态
        if (this.phase === 'rolling-back') {
            return {cancelled: false, status: this.status()};
        }
        if (this.cancelling) {
            // 幂等：重复点取消不重复杀进程（也就不会误杀回滚那一轮 pip）
            return {cancelled: true, status: this.status()};
        }

        this.cancelling = true;
        this.cancelRequested = true;
        // 立刻可见的第一步：先「正在停止下载」，回滚开始时再切到「正在回滚…」
        this.stage = this.phase === 'downloading'
            ? '正在停止下载（此阶段取消不会改动现有环境）…'
            : '正在停止安装（随后会回滚到 CPU 版 torch，可能要几分钟）…';
        this.message = this.phase === 'downloading'
            ? '已请求取消，正在停止下载…'
            : '已请求取消，正在停止安装，随后会回滚到 CPU 版 torch…';
        this.push('🔄 用户点击取消，正在终止 pip 进程树…');

        const child = this.child;
        if (child) {
            this.killChildTree(child);
        } else {
            // 没有子进程也不代表卡住：pipInstall 的 watchdog 会在下一个 tick（≤5s）
            // 看到 cancelRequested 后自己收尾，这里只是记一笔
            this.push('[cancel] 当前没有正在运行的 pip 进程，等当前步骤结束后收尾');
        }
        return {cancelled: true, status: this.status()};
    }

    /**
     * 杀掉 pip 整棵进程树。
     *
     * 为什么不用 child.kill()：Windows 上 pip 会再拉子进程（下载/解压/编译），
     * 单杀 pip 会把子进程留在后台继续写 site-packages。taskkill /T 收整棵树。
     * taskkill 本身也可能起不来（被策略/沙箱拦），这时退化成 child.kill()。
     */
    private killChildTree(child: ChildProcess): void {
        const pid = child.pid;
        if (!pid) {
            try {
                child.kill();
            } catch {
                // 进程已退出
            }
            return;
        }
        if (process.platform !== 'win32') {
            try {
                child.kill('SIGTERM');
            } catch {
                // 进程已退出
            }
            return;
        }
        try {
            const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore'
            });
            killer.on('error', (error) => {
                this.push(`[cancel] taskkill 启动失败（${error.message}），改用 child.kill()`);
                try {
                    child.kill();
                } catch {
                    // 进程已退出
                }
            });
            killer.on('close', (code) => {
                // 0 表示整棵树都收了；非 0 常见于 pip 已自行退出，补一刀更稳
                if (code !== 0) {
                    this.push(`[cancel] taskkill 退出码 ${code}，再补一次 child.kill()`);
                    try {
                        child.kill();
                    } catch {
                        // 进程已退出
                    }
                }
            });
        } catch (error) {
            this.push(`[cancel] taskkill 调用失败（${error instanceof Error ? error.message : String(error)}），改用 child.kill()`);
            try {
                child.kill();
            } catch {
                // 进程已退出
            }
        }
    }

    /** 每一步 await 之后确认一次取消：否则取消后还会接着试下一个下载源 */
    private throwIfCancelled(): void {
        if (this.cancelRequested) throw new CudaCancelledError();
    }

    private async runInstall(python: string, currentVersion: string | null): Promise<void> {
        try {
            const base = baseVersion(currentVersion);
            const target = base ? `${base}` : 'torch';
            const indexes = [process.env.MUSICBOX_PYTORCH_INDEX, ...DEFAULT_INDEXES].filter(Boolean) as string[];

            // 两段式安装：先 `pip download` 到临时目录，再 `--no-index` 本地安装。
            // 这样「下载阶段取消」根本不碰现有环境 —— 不需要回滚，点取消立刻结束；
            // 只有真正开始解包安装之后取消，才需要回滚（那一段本来就短得多）。
            const downloadDir = this.prepareDownloadDir(python);

            let lastError = '';
            for (const index of indexes) {
                this.throwIfCancelled();
                this.push(`[source] ${index}`);

                this.phase = 'downloading';
                this.stage = '正在下载 CUDA 版 torch（约 2.4 GB；此阶段取消不会改动现有分析环境）';
                const downloaded = await this.pipInstall(python, [
                    'download',
                    // 只下 torch 本体：pip download 不会因为依赖已安装就跳过，
                    // 不加 --no-deps 会把 numpy/scipy 等几十个 wheel 也重下一遍
                    '--no-deps',
                    target,
                    '--index-url', index,
                    '--extra-index-url', 'https://pypi.org/simple',
                    '--dest', downloadDir,
                    '--disable-pip-version-check',
                    '--timeout', '30',
                    '--retries', '3'
                ], {idleTimeoutMs: IDLE_TIMEOUT_MS, hardTimeoutMs: HARD_TIMEOUT_MS});
                if (this.cancelRequested || downloaded === CANCELLED_EXIT) throw new CudaCancelledError();
                if (downloaded !== 0) {
                    lastError = `下载退出码 ${downloaded}`;
                    this.push(`[warn] ${index} 下载失败（${lastError}），尝试下一个源`);
                    this.cleanDownloadDir(downloadDir);
                    fs.mkdirSync(downloadDir, {recursive: true});
                    continue;
                }

                // 到这里才开始真正改动 site-packages：之后的取消需要回滚
                this.envTouched = true;
                this.phase = 'installing';
                this.stage = '正在安装 CUDA 版 torch（本地解包约 4.3 GB；此时取消会回滚到 CPU 版）';
                const installed = await this.pipInstall(python, [
                    'install',
                    '--no-index',
                    '--find-links', downloadDir,
                    target,
                    '--no-warn-script-location',
                    '--disable-pip-version-check'
                ], {idleTimeoutMs: INSTALL_IDLE_TIMEOUT_MS, hardTimeoutMs: INSTALL_HARD_TIMEOUT_MS});
                if (this.cancelRequested || installed === CANCELLED_EXIT) throw new CudaCancelledError();
                if (installed === 0) {
                    await this.verifyAndFinish();
                    return;
                }
                lastError = `本地安装退出码 ${installed}`;
                this.push(`[warn] ${index} 本地安装失败（${lastError}），尝试下一个源`);
                this.cleanDownloadDir(downloadDir);
                fs.mkdirSync(downloadDir, {recursive: true});
            }

            throw new Error(`所有下载源都失败了（最后一次：${lastError}）`);
        } catch (error) {
            if (error instanceof CudaCancelledError) {
                await this.finishCancelled(python);
                return;
            }
            const reason = error instanceof Error ? error.message : String(error);
            this.push(`[error] ${reason}`);
            this.phase = 'rolling-back';
            this.stage = '安装失败，正在回滚到 CPU 版 torch…（先卸载，再装回）';
            // 失败回落这一轮必须跑完：清掉取消标记，避免 watchdog 把回滚 pip 当成「被取消的安装」杀掉
            this.cancelRequested = false;
            let rolled = false;
            try {
                rolled = await this.rollbackToCpu(python);
            } catch (rollbackError) {
                this.push(`[rollback error] ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
            } finally {
                // 结论必须在回滚那一段之外落定：失败回滚同样要放掉 installing
                this.installing = false;
                this.cancelling = false;
                this.stage = '';
            }
            this.state = 'error';
            this.message = rolled
                ? `GPU 加速安装失败（${reason}）。已回滚到 CPU 版 torch，分析功能未受影响。`
                : `GPU 加速安装失败（${reason}），且回滚未成功。请点「修复分析环境」重装依赖。`;
            this.setNotice(this.state, this.message);
            this.refreshProbe(true);
            this.onFinished?.();
        } finally {
            // 兜底：任何路径（取消、回滚抛异常、回滚超时被杀、进程树没退干净）
            // 都必须把「安装中 / 正在取消」放掉，否则界面永远停在「正在取消…」，分析也一直被 busy 挡住
            this.phase = 'idle';
            this.child = null;
            this.cancelRequested = false;
            this.cancelling = false;
            this.envTouched = false;
            this.cleanDownloadDir();
            if (this.installing) {
                this.installing = false;
                this.stage = '';
                this.message = '安装流程已被中断，当前仍是 CPU 版 torch（可重新点「安装 GPU 加速」）';
                this.state = 'not-installed';
                this.push('[warn] 安装流程异常结束，已重置为未安装状态');
                this.refreshProbe(true);
                this.onFinished?.();
            }
        }
    }

    /**
     * 用户主动取消后的收尾：用随包 wheel 把 CPU 版 torch 装回去。
     *
     * 注意：这里必须把 cancelRequested 清掉再跑回滚——否则 watchdog 会把回滚那次 pip
     * 也当成「被取消的安装」再杀一遍，torch 就真停在半装状态了。
     *
     * 结论一定在 finally 里落定：回滚抛异常、回滚超时被杀、wheel 目录不存在，
     * 任何一条都必须把 installing/cancelling 放掉并给出可操作文案。
     */
    private async finishCancelled(python: string): Promise<void> {
        this.cancelRequested = false;

        // 下载阶段取消：pip 只写了临时目录，site-packages 一点没动 —— 不需要回滚，立刻结束。
        // 这是用户「点下载马上点取消却要等很久」的直接解法。
        if (!this.envTouched) {
            this.installing = false;
            this.cancelling = false;
            this.phase = 'idle';
            this.stage = '';
            this.state = 'not-installed';
            this.message = '已取消（下载阶段尚未改动分析环境，无需回滚）';
            this.setNotice(this.state, this.message);
            this.push(`✅ ${this.message}`);
            this.onFinished?.();
            return;
        }

        this.phase = 'rolling-back';
        this.installing = true;
        this.cancelling = true;
        // 第二步立刻可见：「正在停止下载」→「正在回滚」
        this.stage = '正在卸载 CUDA 版 torch（要删上万个文件，可能要几分钟）…';
        this.message = '已停止下载，正在回滚到 CPU 版 torch（先卸载 CUDA 版，再装回 CPU 版）…';
        this.push('🔄 用户取消安装：pip 已终止，正在用随包 wheel 回滚到 CPU 版 torch');

        let rolled = false;
        let rollbackError = '';
        try {
            rolled = await this.rollbackToCpu(python);
        } catch (error) {
            rollbackError = error instanceof Error ? error.message : String(error);
            this.push(`[rollback error] ${rollbackError}`);
        } finally {
            // 放掉「安装中 / 正在取消」：这一步失败也必须执行，否则界面永远卡在「正在取消…」
            this.installing = false;
            this.cancelling = false;
            this.stage = '';
        }

        // 探测放在 installing 放掉之后：spawnSync 会阻塞主进程最多 20s，
        // 期间轮询拿不到状态、界面看起来又死住了。
        // 回滚成功时 rollbackToCpu 内部已经强制探过一次，这里不重复（省掉一次 20s 阻塞）
        if (!rolled) {
            try {
                this.refreshProbe(true);
            } catch (error) {
                this.push(`[probe error] ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        if (rolled) {
            this.state = 'not-installed';
            this.message = '已取消，已回滚到 CPU 版 torch（分析仍可继续使用 CPU）';
            this.push(`✅ ${this.message}`);
        } else {
            this.state = 'error';
            this.message = rollbackError
                ? `已取消安装，但回滚到 CPU 版 torch 失败（${rollbackError}）。请点「修复分析环境」重装依赖。`
                : '已取消安装，但回滚到 CPU 版 torch 失败。分析可能暂时不可用，请点「修复分析环境」重装依赖。';
            this.push(`❌ ${this.message}`);
        }
        this.setNotice(this.state, this.message);
        this.onFinished?.();
    }

    /** 装完必须真的校验一次：pip 退出 0 但 CUDA 不可用（驱动太老/显存不足）并不罕见 */
    private async verifyAndFinish(): Promise<void> {
        this.stage = '正在校验 CUDA 是否真的可用…';
        const probe = this.refreshProbe(true);
        this.installing = false;
        if (probe.ok && probe.cuda) {
            this.state = 'ready';
            this.message = `GPU 加速已就绪：${this.gpuName}（torch ${probe.version}）`;
            this.push(`[ok] torch ${probe.version}，cuda=True`);
        } else {
            this.state = 'error';
            this.message = 'CUDA 版 torch 已装上，但 torch.cuda.is_available() 仍为 False（通常是显卡驱动过旧或该显卡不支持当前 CUDA 版本）';
            this.setNotice('error', this.message);
            this.push(`[error] torch ${probe.version ?? '?'}，cuda=False`);
        }
        this.stage = '';
        this.onFinished?.();
    }

    /** 回滚：用随包的 CPU wheel 强制重装回原样，保证分析还能用 */
    /**
     * 准备下载缓存目录：放在 runtime\.cuda-wheels-tmp（与安装同盘，避免跨盘复制 2.4 GB）。
     * 每次开始先清空，防止上次残留的 wheel 被 --no-index 误用。
     */
    private prepareDownloadDir(python: string): string {
        const dir = path.resolve(path.join(path.dirname(python), '..', '.cuda-wheels-tmp'));
        try {
            fs.rmSync(dir, {recursive: true, force: true});
        } catch {
            // 上次残留删不掉也不影响：download 会覆盖同名文件
        }
        fs.mkdirSync(dir, {recursive: true});
        this.downloadDir = dir;
        this.push(`[download] 临时目录：${dir}`);
        return dir;
    }

    /** 清理下载缓存（2.4 GB）：成功、失败、取消都要清，别把用户磁盘越塞越满 */
    private cleanDownloadDir(dir?: string | null): void {
        const target = dir ?? this.downloadDir;
        this.downloadDir = null;
        if (!target) return;
        try {
            fs.rmSync(target, {recursive: true, force: true});
            this.push('[download] 已清理临时目录');
        } catch (error) {
            this.push(`[warn] 清理临时目录失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async rollbackToCpu(python: string): Promise<boolean> {
        const wheels = this.getWheelsDir();
        const probe = this.probe;
        const base = baseVersion(probe?.version);
        if (!wheels || !fs.existsSync(wheels)) {
            this.push('[error] 找不到随包 wheel 目录，无法自动回滚');
            return false;
        }
        // 探不到版本（例如探测本身失败）时，从随包 wheel 文件名里反推，避免回滚成「任意版本」而装错
        let spec = base ? `torch==${base}` : 'torch';
        if (!base) {
            try {
                const wheel = fs.readdirSync(wheels).find((name) => /^torch-[\d.]+.*\.whl$/i.test(name));
                const matched = wheel?.match(/^torch-([\d.]+)/i);
                if (matched) spec = `torch==${matched[1]}`;
            } catch {
                // 读不到就用不带版本的 spec，pip 会在 --no-index 下挑唯一可用的那个
            }
        }
        this.push(`[rollback] pip install --no-index --find-links "${wheels}" ${spec}`);
        const code = await this.pipInstall(
            python,
            [
                'install', '--force-reinstall', spec,
                '--no-index', '--find-links', wheels,
                '--no-warn-script-location', '--disable-pip-version-check'
            ],
            {
                // 回滚单独用短得多的空闲超时：卸载 4.3 GB / 1.3 万个文件时 pip 长时间无输出，
                // 沿用 5 分钟/3 小时会让界面在「正在取消…」上挂到天亮
                idleTimeoutMs: ROLLBACK_IDLE_TIMEOUT_MS,
                hardTimeoutMs: ROLLBACK_HARD_TIMEOUT_MS,
                rollback: true
            }
        );
        // pip 可能因为临时目录清理等外围问题返回非 0，但包其实已经换回来了。
        // 以「torch 能否 import」作为唯一判据，避免误报「回滚失败」把用户吓去重装。
        // 探测本身是 spawnSync（最坏 20s 阻塞），先把阶段显示出来，别让界面停在上一句
        this.stage = '正在校验回滚结果（torch 能否正常导入，约 20 秒）…';
        const afterProbe = this.refreshProbe(true);
        return afterProbe.ok || code === 0;
    }

    /**
     * 跑一次 pip，逐行把输出写进日志。
     *
     * Args:
     *     python: 解释器路径。
     *     args: pip 参数（不含 `-m pip`）。
     *     options: 超时与阶段策略（回滚那一轮要短得多的空闲超时）。
     *
     * Returns:
     *     pip 退出码；被空闲/硬超时杀掉时返回 -1；因用户取消结束时返回 -2。
     */
    private pipInstall(python: string, args: string[], options: PipOptions = {}): Promise<number> {
        const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
        const hardTimeoutMs = options.hardTimeoutMs ?? HARD_TIMEOUT_MS;
        return new Promise((resolve) => {
            this.push(`$ ${path.basename(python)} -m pip ${args.join(' ')}`);

            let child: ChildProcess;
            try {
                child = spawn(python, ['-m', 'pip', ...args], {
                    windowsHide: true,
                    env: {...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1'}
                });
            } catch (error) {
                // Node 在 EPERM/ENOENT 这类错误上是「同步抛出」而不是走 error 事件，
                // 不接住会让整个 runInstall 以未捕获异常结束（安装永远卡在 installing）。
                this.push(`[spawn error] ${error instanceof Error ? error.message : String(error)}`);
                resolve(-1);
                return;
            }
            // 记住当前 pip 进程：用户点「取消」时要能立刻找到它并收掉整棵进程树
            this.child = child;

            let settled = false;
            let killed = false;
            /** 因用户取消而结束（与空闲/硬超时区分，日志与上层处理都不同） */
            let cancelledHere = false;
            /** kill 之后等 close 的截止时刻（ms）；0 表示这一轮还没杀过进程 */
            let killDeadline = 0;
            let heartbeat: NodeJS.Timeout | null = null;

            const finish = (code: number): void => {
                if (settled) return;
                settled = true;
                clearInterval(watchdog);
                if (heartbeat !== null) {
                    clearInterval(heartbeat);
                    heartbeat = null;
                }
                if (this.child === child) this.child = null;
                resolve(cancelledHere ? CANCELLED_EXIT : code);
            };

            /**
             * 杀整棵树并记下「等 close 的截止时刻」。
             *
             * 不能只依赖 'close'：taskkill 收掉进程树后，Node 的 close 依赖所有 stdio 句柄关闭，
             * pip 拉起的孙子进程没被收干净、句柄被别处复制，close 就可能永远不来。
             */
            const killAndWaitClose = (): void => {
                if (killDeadline === 0) killDeadline = Date.now() + KILL_GRACE_MS;
                try {
                    this.killChildTree(child);
                } catch {
                    // 进程可能已经退出
                }
            };

            const handle = (chunk: Buffer): void => {
                for (const line of chunk.toString('utf-8').split('\n')) this.push(line);
            };
            child.stdout?.on('data', handle);
            child.stderr?.on('data', handle);
            child.on('error', (error) => {
                this.push(`[spawn error] ${error.message}`);
                finish(-1);
            });
            child.on('close', (code) => {
                // 取消导致的退出不能当成「pip 失败」：上层要按取消处理（回滚 + 用户态文案）
                if (this.cancelRequested || cancelledHere) cancelledHere = true;
                finish(killed ? -1 : code ?? -1);
            });

            const started = Date.now();
            // 回滚阶段的心跳：只刷阶段文案、每 30 秒追加一行「还活着」，
            // 且 **不** 重置 lastProgressAt —— 否则空闲超时永远不会触发，回滚就真能挂到天亮
            if (options.rollback) {
                heartbeat = setInterval(() => {
                    if (settled) return;
                    const secs = Math.max(0, Math.round((Date.now() - started) / 1000));
                    const base = (this.stage || '正在回滚到 CPU 版 torch')
                        .replace(/（已等待 \d+ 秒…）$/, '');
                    this.stage = `${base}（已等待 ${secs} 秒…）`;
                    if (secs > 0 && secs % 30 === 0) {
                        this.note(`⏳ 回滚仍在进行（已等待 ${secs} 秒，pip 最近没有新输出）`);
                    }
                }, ROLLBACK_HEARTBEAT_MS);
            }

            const watchdog = setInterval(() => {
                const now = Date.now();
                // 1) 已经杀过进程树但 close 迟迟不来：宽限期一到就强制结算，绝不无限等
                if (killDeadline !== 0 && now >= killDeadline) {
                    this.push(
                        `[cancel] 进程树已终止但 close 未回调（等 ${Math.round(KILL_GRACE_MS / 1000)} 秒），强制结束这一轮 pip`
                    );
                    finish(-1);
                    return;
                }
                // 2) 用户点了取消：只杀一次；close 不来由上面的宽限期兜底
                if (this.cancelRequested && !cancelledHere) {
                    cancelledHere = true;
                    this.push('[cancel] 正在终止 pip 进程树…');
                    killAndWaitClose();
                    return;
                }
                // 3) 空闲 / 硬超时（回滚那一轮用 options 里的短超时）
                const idle = now - Math.max(this.lastProgressAt, started);
                if (idle > idleTimeoutMs || now - started > hardTimeoutMs) {
                    killed = true;
                    this.push(
                        `[timeout] pip 超过 ${Math.round(idle / 60000)} 分钟没有新输出（本轮上限 ${Math.round(idleTimeoutMs / 60000)} 分钟），已终止`
                    );
                    killAndWaitClose();
                    finish(-1);
                }
            }, WATCHDOG_TICK_MS);
        });
    }
}
