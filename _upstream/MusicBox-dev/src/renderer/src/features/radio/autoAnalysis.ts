/**
 * 添加新歌后自动分析。
 *
 * 只由「实际新增了歌曲」的库操作调用（扫描 / 刷新 / 导入 / 设置页添加文件夹后扫描），
 * 首次加载曲库缓存不会走到这里；调用方用操作前后的曲目集合对比确认确有新增。
 * 自动分析不弹确认框、不自动安装环境依赖、不显示阻塞遮罩；环境不可用时只做轻量提示。
 */

import {showToast} from '@utils/index.js';
import {cacheManager} from '@/shared/cache';
import type {MusicBoxSettings} from '@api/types/settings';
import type {Track} from '@api/types/library';
import {resolveAutoAnalyzeNewTracks} from '@/features/settings/settingDefaults';
import type {AnalysisStatus} from './analysisTypes';
import {notifyAnalysisStartedExternally} from './AnalysisButtonController';

interface AnalysisBridge {
    status: () => Promise<AnalysisStatus>;
    run: () => Promise<{started: boolean; status: AnalysisStatus}>;
}

/** 短时间多次入库（例如一次刷新多个目录）合并成一次自动分析 */
const AUTO_ANALYSIS_DEBOUNCE_MS = 1000;
/** 环境不可用提示的冷却时间，避免连续扫描时刷屏 */
const UNAVAILABLE_TOAST_COOLDOWN_MS = 60_000;
const SETTINGS_CACHE_KEY = 'musicbox-settings';

let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let lastUnavailableToastAt = 0;

/** 读取 localStorage 中的设置（未设置过时默认开启） */
export function isAutoAnalyzeNewTracksEnabled(): boolean {
    const settings = cacheManager.getLocalCache<MusicBoxSettings>(SETTINGS_CACHE_KEY) || {};
    return resolveAutoAnalyzeNewTracks(settings);
}

function trackIdentity(track: Track): string {
    return String(track.filePath || track.path || track.fileId || track.id || track.title || '').trim();
}

/**
 * 统计 after 相比 before 新增的曲目数（按 filePath 去重）。
 * before / after 任一方不是数组时返回 0，避免拿不到基线时把整个曲库误判成新增。
 */
export function countNewTracks(
    before: readonly Track[] | null | undefined,
    after: readonly Track[] | null | undefined
): number {
    if (!Array.isArray(before) || !Array.isArray(after)) return 0;

    const known = new Set<string>();
    for (const track of before) {
        const key = trackIdentity(track);
        if (key) known.add(key);
    }

    let added = 0;
    for (const track of after) {
        const key = trackIdentity(track);
        if (!key || known.has(key)) continue;
        known.add(key);
        added++;
    }
    return added;
}

function resolveBridge(): AnalysisBridge | null {
    const analysis = (window as unknown as {electronAPI?: {analysis?: Partial<AnalysisBridge>}})
        .electronAPI?.analysis;
    if (!analysis || typeof analysis.status !== 'function' || typeof analysis.run !== 'function') {
        return null;
    }
    return analysis as AnalysisBridge;
}

function isEnvironmentReady(status: AnalysisStatus): boolean {
    if (!status.root) return false;
    if (!status.environment) {
        // 旧版主进程没有环境探测字段：交给 run() 自己判断，失败也不自动准备
        return true;
    }
    return status.environment.state === 'ready';
}

function notifyUnavailable(status: AnalysisStatus): void {
    const environment = status.environment;
    console.warn(
        '⚠️ 新歌已添加，但分析环境不可用，未自动分析:',
        environment?.state ?? 'unknown',
        environment?.details || status.message || '未知原因'
    );

    const now = Date.now();
    if (now - lastUnavailableToastAt < UNAVAILABLE_TOAST_COOLDOWN_MS) return;
    lastUnavailableToastAt = now;
    showToast('新歌已添加，但分析环境不可用，未自动分析', 'warning', 3600);
}

async function runAutoAnalysisIfEnabled(): Promise<void> {
    // 防抖期间设置可能被改过：真正启动前重新读取
    if (!isAutoAnalyzeNewTracksEnabled()) return;
    const bridge = resolveBridge();
    if (!bridge) return;

    let status: AnalysisStatus;
    try {
        status = await bridge.status();
    } catch (error) {
        console.warn('⚠️ 自动分析读取状态失败:', error);
        return;
    }

    // 已有分析 / 环境准备在跑：不重复启动（主进程本来也会拒绝）
    if (status.running || status.preparing) return;

    if (!isEnvironmentReady(status)) {
        notifyUnavailable(status);
        return;
    }

    try {
        const result = await bridge.run();
        if (result?.started) {
            lastUnavailableToastAt = 0;
            showToast('发现新歌，已开始自动分析', 'info', 2600);
            notifyAnalysisStartedExternally();
            return;
        }
        const nextStatus = result?.status ?? status;
        if (nextStatus.running || nextStatus.preparing) return;
        notifyUnavailable(nextStatus);
    } catch (error) {
        console.warn('⚠️ 自动分析启动失败:', error);
    }
}

function scheduleAutoAnalysis(): void {
    if (pendingTimer !== null) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
        pendingTimer = null;
        void runAutoAnalysisIfEnabled();
    }, AUTO_ANALYSIS_DEBOUNCE_MS);
}

/**
 * 库操作结束后调用：只有操作前后对比确实多出曲目、且设置开启时才安排自动分析。
 * 不阻塞调用方；短时间多次调用会被防抖合并为一次（主进程分析本身按增量扫描）。
 *
 * @returns 是否安排了一次自动分析（设置关闭 / 没有新增时返回 false）
 */
export function requestAutoAnalysisAfterLibraryChange(
    before: readonly Track[] | null | undefined,
    after: readonly Track[] | null | undefined
): boolean {
    if (!isAutoAnalyzeNewTracksEnabled()) return false;
    const added = countNewTracks(before, after);
    if (added <= 0) return false;
    scheduleAutoAnalysis();
    return true;
}
