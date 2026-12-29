/**
 * 顶栏「分析新歌」按钮的控制器。
 *
 * 点击后由主进程起 Python 流水线（analysis/run_analysis.py → export_radio_data.py），
 * 这里只负责轮询状态、更新按钮与提示，不做任何分析逻辑。
 *
 * Python 环境不可用时（缺依赖 / 版本过低 / 解释器损坏），可经确认框走
 * `analysis:prepare` 自动创建虚拟环境并安装依赖；不能自动修复时把原因写进
 * 按钮 title，让用户悬停即可看到，而不是「点了没反应」。
 */

import {showToast} from '@utils/index.js';
import {appConfirmationService} from '@/features/appShell/service';
import type {AnalysisEnvironment, AnalysisStatus, AnalysisStage} from './analysisTypes';
import {ProgressOverlay, PREPARE_STEPS, ANALYZE_STEPS, resolveStepIndex} from './ProgressOverlay';

interface AnalysisRunResult {
    started: boolean;
    status: AnalysisStatus;
}

interface AnalysisBridge {
    status: () => Promise<AnalysisStatus>;
    run: () => Promise<AnalysisRunResult>;
    // 主进程尚未升级时不存在，调用前必须探测
    prepare?: () => Promise<AnalysisRunResult>;
}

const POLL_INTERVAL_MS = 2000;
const DEFAULT_TITLE = '分析新歌（情绪/风格/BPM）';

const STAGE_LABELS: Record<AnalysisStage, string> = {
    idle: '空闲',
    analyzing: '分析曲目',
    exporting: '导出快照',
    preparing: '准备分析环境',
    done: '完成',
    empty: '曲库为空',
    error: '出错'
};

/** 本轮「发现 / 待分析 / 跳过」统计，三项齐全才认为可展示 */
interface AnalysisCounts {
    discovered: number;
    pending: number;
    skipped: number;
}

/**
 * 读出统计数字。
 * 主进程侧这三个字段可能是 `null`（还没输出统计行）或 `undefined`（旧版本主进程），
 * 所以只认「三个都是 number」——把「不知道」显示成 0 会让用户以为一首都不用分析。
 */
function readCounts(status: AnalysisStatus): AnalysisCounts | null {
    const {discovered, pending, skipped} = status;
    if (typeof discovered !== 'number' || typeof pending !== 'number' || typeof skipped !== 'number') {
        return null;
    }
    return {discovered, pending, skipped};
}

/** 「待分析 M / 共 N 首（跳过 K）」 */
function formatCounts(counts: AnalysisCounts): string {
    return `待分析 ${counts.pending} / 共 ${counts.discovered} 首（跳过 ${counts.skipped}）`;
}

/**
 * 完成提示。用户最大的困惑是「明明有标签，为什么每次还分析很久」，
 * 所以结束语必须点明本次实际重算了几首、复用了多少旧结果。
 */
function finishText(status: AnalysisStatus): string {
    const counts = readCounts(status);
    if (!counts) {
        // 拿不到数字（旧版主进程 / 统计行没解析到）：主进程的 message 已经是整句，
        // 直接用它，别再拼一个「分析完成：」前缀（否则会出现「分析完成：分析完成」）
        return status.message || '分析完成：快照已更新';
    }
    if (counts.pending === 0) {
        return `曲库已全部分析（${counts.discovered} 首），本次无需重算（跳过 ${counts.skipped} 首）`;
    }
    return `分析完成：本次重算 ${counts.pending} 首，跳过 ${counts.skipped} 首（共 ${counts.discovered} 首）`;
}

function resolveBridge(): AnalysisBridge | null {
    const api = (window as unknown as {electronAPI?: {analysis?: AnalysisBridge}}).electronAPI;
    return api?.analysis ?? null;
}

/** 环境结论是否属于「装依赖 / 重建环境」就能修好的类型 */
function isFixable(state: AnalysisEnvironment['state']): boolean {
    return state === 'missing-packages' || state === 'too-old' || state === 'broken';
}

// 顶栏图标按钮 + 首页 / 风格页的「分析曲库」按钮共用同一套逻辑
const ANALYZE_BUTTON_SELECTOR = '#analyze-btn, [data-role="analyze-btn"]';

interface AnalysisButtonBinding {
    button: HTMLButtonElement;
    startPolling: (options?: {silent?: boolean}) => void;
    isPolling: () => boolean;
    dispose: () => void;
}

// 首页 / 风格页每次 render 都会重建 DOM，旧按钮断开后要及时清理定时器与浮层
const analysisButtonBindings = new Set<AnalysisButtonBinding>();
/** 当前分析是否由「添加新歌后自动分析」等外部入口拉起（静默轮询，不弹进度浮层） */
let externalAnalysisInProgress = false;
/** 同一轮分析可能被顶栏 + 首页/风格页多个按钮同时轮询，完成提示去重 */
let lastFinishNoticeKey = '';
let lastFinishNoticeAt = 0;
const FINISH_NOTICE_DEDUPE_MS = 4000;

function shouldNotifyAnalysisFinish(status: AnalysisStatus): boolean {
    const key = [status.stage, status.message, status.discovered ?? '', status.pending ?? '', status.skipped ?? ''].join('|');
    const now = Date.now();
    if (key === lastFinishNoticeKey && now - lastFinishNoticeAt < FINISH_NOTICE_DEDUPE_MS) {
        return false;
    }
    lastFinishNoticeKey = key;
    lastFinishNoticeAt = now;
    return true;
}

function pruneDisconnectedAnalysisButtons(): void {
    for (const binding of Array.from(analysisButtonBindings)) {
        if (binding.button.isConnected) continue;
        binding.dispose();
        analysisButtonBindings.delete(binding);
    }
}

/**
 * 外部入口（添加新歌后自动分析）启动分析后调用：
 * 让已绑定的分析按钮进入忙碌态并开始静默轮询，顶栏 / 首页的按钮状态会跟着更新。
 * 不显示 ProgressOverlay（只有用户手动点击分析按钮才显示进度浮层）。
 */
export function notifyAnalysisStartedExternally(): void {
    externalAnalysisInProgress = true;
    pruneDisconnectedAnalysisButtons();
    analysisButtonBindings.forEach((binding) => {
        binding.startPolling({silent: true});
    });
}

export function bindAnalysisButton(): void {
    const bind = (): void => {
        pruneDisconnectedAnalysisButtons();
        document.querySelectorAll<HTMLButtonElement>(ANALYZE_BUTTON_SELECTOR).forEach((button) => {
            bindAnalysisButtonElement(button);
        });
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind, {once: true});
    } else {
        bind();
    }
}

function bindAnalysisButtonElement(button: HTMLButtonElement): void {
    // 首页 / 风格页每次 render 都会重建 DOM，本函数会被反复调用：用 dataset 守卫避免重复挂监听/轮询
    if (button.dataset.analysisBound === '1') return;
    const bridge = resolveBridge();
    if (!bridge) return;
    button.dataset.analysisBound = '1';

    let timer: ReturnType<typeof setInterval> | null = null;
        let silentPolling = false;
        // 长任务进度浮层：准备环境用全屏遮罩，分析曲库用右下角卡片
        const overlay = new ProgressOverlay();

        const envTitle = (environment: AnalysisEnvironment): string =>
            `分析新歌（${environment.details || 'Python 分析环境不可用'}）`;

        const finish = (status: AnalysisStatus): void => {
            overlay.hide();
            if (timer !== null) {
                clearInterval(timer);
                timer = null;
            }
            silentPolling = false;
            externalAnalysisInProgress = false;
            button.disabled = false;
            button.classList.remove('busy');
            // 环境不可用且无法自动准备时，保留原因提示，避免悬停又回到默认文案
            const environment = status.environment;
            if (environment && status.canPrepare === false && environment.state !== 'ready') {
                button.title = envTitle(environment);
            } else {
                button.title = DEFAULT_TITLE;
            }
            if (status.stage === 'done' || status.stage === 'empty' || status.stage === 'error') {
                if (shouldNotifyAnalysisFinish(status)) {
                    if (status.stage === 'done') {
                        // 用统计数字说话：本次重算多少 / 跳过多少，别再只说「快照已更新」
                        showToast(finishText(status), 'success', 3600);
                    } else if (status.stage === 'empty') {
                        // 曲库为空不是故障：给一句能照做的提示，别用红色「分析失败」吓人
                        showToast(status.message || '曲库为空：请先添加音乐文件夹并扫描', 'info', 4200);
                    } else {
                        showToast(`分析失败：${status.message || '未知错误'}`, 'error', 4000);
                    }
                }
            }
        };

        const poll = async (): Promise<void> => {
            try {
                const status = await bridge.status();
                const lastLine = status.log[status.log.length - 1];
                // 准备环境期间主进程可能短暂报 stage='error'，只有 running/preparing 都结束才算完
                if (status.preparing) {
                    button.title = lastLine ? `准备分析环境（${lastLine}）` : '准备分析环境…';
                    if (lastLine) button.dataset.hint = lastLine;
                    if (!silentPolling) {
                        if (!overlay.visible) {
                            overlay.show({title: '正在准备分析环境', steps: PREPARE_STEPS, blocking: true});
                        }
                        overlay.update(resolveStepIndex(lastLine ?? '', PREPARE_STEPS), status.log);
                    }
                    return;
                }
                if (status.running) {
                    // 统计行在模型加载前就输出，所以「待分析 M 首」几乎立刻可读，
                    // 用户不用盯着刷屏的日志猜这次到底要跑多少首。
                    const counts = readCounts(status);
                    button.title = counts
                        ? `分析中（${STAGE_LABELS[status.stage]}）· ${formatCounts(counts)}`
                        : `分析中（${STAGE_LABELS[status.stage]}）…`;
                    if (lastLine) button.dataset.hint = lastLine;
                    if (!silentPolling) {
                        if (!overlay.visible) {
                            overlay.show({title: '正在分析曲库', steps: ANALYZE_STEPS, blocking: false});
                        }
                        if (counts) overlay.setTitle(`正在分析曲库 · ${formatCounts(counts)}`);
                        overlay.update(status.stage === 'exporting' ? 1 : 0, status.log);
                    }
                    return;
                }
                finish(status);
            } catch (error) {
                console.warn('⚠️ 轮询分析状态失败:', error);
            }
        };

        const startPolling = (options?: {silent?: boolean}): void => {
            button.disabled = true;
            button.classList.add('busy');
            silentPolling = Boolean(options?.silent);
            if (timer !== null) clearInterval(timer);
            timer = setInterval(() => {
                void poll();
            }, POLL_INTERVAL_MS);
            // 立即拉一次状态，避免按钮短时间内停在旧标题上
            void poll();
        };

        /** 弹确认框；dialogs 宿主未就绪时回退到原生 confirm，别让点击静默失败 */
        const askPrepare = async (environment: AnalysisEnvironment): Promise<boolean> => {
            const message = `检测到本机 Python 环境不可用：\n${environment.details}\n\n是否自动创建分析环境并安装依赖？\n` +
                '（约 1–2 GB 磁盘、首次需要联网下载，可能要几分钟）';
            try {
                return await appConfirmationService.confirm({
                    title: '需要准备分析环境',
                    message,
                    confirmText: '开始安装',
                    type: 'warning'
                });
            } catch (error) {
                console.warn('⚠️ 确认框服务不可用，回退到 window.confirm:', error);
                return window.confirm(message);
            }
        };

        const startPrepare = async (): Promise<void> => {
            if (typeof bridge.prepare !== 'function') {
                console.warn('⚠️ 主进程缺少 analysis:prepare，无法自动准备分析环境');
                showToast('当前版本不支持自动准备分析环境，请按提示手动安装 Python 依赖', 'error', 5000);
                return;
            }
            button.disabled = true;
            button.classList.add('busy');
            button.title = '准备分析环境…';
            try {
                const result = await bridge.prepare();
                if (!result.started) {
                    button.disabled = false;
                    button.classList.remove('busy');
                    const detail = result.status.environment?.details
                        || result.status.message
                        || '无法准备分析环境';
                    console.warn('⚠️ 准备分析环境未启动:', detail, result.status);
                    showToast(detail, 'error', 5000);
                    return;
                }
                showToast('开始准备分析环境，首次安装可能需要几分钟…', 'info', 4000);
                overlay.show({title: '正在准备分析环境', steps: PREPARE_STEPS, blocking: true});
                startPolling();
            } catch (error) {
                button.disabled = false;
                button.classList.remove('busy');
                console.error('❌ 准备分析环境失败:', error);
                showToast('准备分析环境失败，请打开开发者工具看控制台', 'error', 4000);
            }
        };

        /** 启动失败：能修就引导用户修，修不了就把原因说清楚 */
        const handleStartFailure = async (result: AnalysisRunResult): Promise<void> => {
            const status = result.status;
            const environment = status.environment;
            const reason = status.message || '无法启动分析（未找到分析工程目录？）';

            if (!environment) {
                // 主进程还没升级到带环境探测的版本，保持旧的「直接 toast」
                console.warn('⚠️ 分析未启动:', reason, status);
                showToast(reason, 'error', 4000);
                return;
            }

            if (isFixable(environment.state) && (status.canPrepare ?? environment.canPrepare)) {
                console.warn('⚠️ 分析环境不可用，询问是否自动准备:', environment.state, environment.details);
                const confirmed = await askPrepare(environment);
                if (confirmed) {
                    await startPrepare();
                    return;
                }
                console.warn('ℹ️ 用户取消了分析环境准备:', environment.details);
                showToast(`分析环境未就绪：${environment.details || reason}`, 'info', 4000);
                return;
            }

            // not-found / 不能自动准备：details 里已经带了「请先安装 Python 3.13」之类的指引
            console.warn('⚠️ 分析环境不可用且无法自动准备:', environment.state, environment.details);
            showToast(environment.details || reason, 'error', 5000);
        };

        analysisButtonBindings.add({
            button,
            startPolling: (options) => startPolling(options),
            isPolling: () => timer !== null,
            dispose: () => {
                if (timer !== null) {
                    clearInterval(timer);
                    timer = null;
                }
                overlay.hide();
            }
        });

        button.addEventListener('click', async () => {
            if (button.disabled) return;
            button.disabled = true;
            button.classList.add('busy');
            try {
                const result = await bridge.run();
                if (!result.started) {
                    button.disabled = false;
                    button.classList.remove('busy');
                    await handleStartFailure(result);
                    return;
                }
                showToast('开始分析新歌…', 'info', 2000);
                overlay.show({title: '正在分析曲库', steps: ANALYZE_STEPS, blocking: false});
                startPolling();
            } catch (error) {
                button.disabled = false;
                button.classList.remove('busy');
                console.error('❌ 启动分析失败:', error);
                showToast('启动分析失败，请打开开发者工具看控制台', 'error', 4000);
            }
        });

        // 页面刷新后如果分析/准备还在跑，按钮要跟着回到「进行中」状态
        void bridge.status().then((status) => {
            const environment = status.environment;
            if (status.running || status.preparing) {
                startPolling({silent: externalAnalysisInProgress});
            } else {
                // 初始查询可能返回旧快照：已有按钮在轮询时不要清掉外部自动分析的静默标记
                const hasActivePolling = Array.from(analysisButtonBindings).some((binding) => binding.isPolling());
                if (!hasActivePolling) {
                    externalAnalysisInProgress = false;
                }
                if (environment && status.canPrepare === false && environment.state !== 'ready') {
                    // 不能自动修复：悬停即可看到原因（点击会给同样的 toast）
                    button.title = envTitle(environment);
                } else if (!status.root) {
                    // 不锁死按钮：点下去会给出明确原因，避免「点了没反应」
                    button.title = '分析新歌（未找到分析工程目录，点击查看原因）';
                }
            }
        }).catch((error: unknown) => {
            console.warn('⚠️ 读取分析状态失败:', error);
        });
}
