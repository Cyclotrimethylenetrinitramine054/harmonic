/**
 * 相似电台的「下一首」预取器（渲染进程侧）
 *
 * 为什么需要预取：音频引擎在歌曲结束时是**同步**要下一首索引的
 * （`getNextTrackIndex()`），而相似度计算在 IPC 的另一端。所以这里在每次
 * 切歌后异步算好下一首并缓存，同步调用时只做一次查表。
 *
 * 计算本身在主进程 `SimilarityService`，这里只负责：
 *   1. 维护最近播放历史（去重、限制长度）
 *   2. 在曲目/播放列表变化时刷新缓存
 *   3. 提供同步 `getNextIndex()` 给 PlaybackQueue
 */

import type {Track} from '@api/types/track';
import {getRadioExplore, subscribeRadioExplore} from './radioExploreStore';

/** 主进程 radio:next 的返回结构（与 SimilarityService.RadioPick 对应） */
export interface RadioPick {
    path: string;
    score: number;
    track?: {
        title?: string;
        artist?: string;
        mood?: string;
        style?: string;
        duration?: number;
        tempo?: number;
        keyName?: string;
        keyMode?: string;
        valence?: number;
        arousal?: number;
    };
}

interface RadioBridge {
    next: (
        filePath: string,
        history?: string[],
        explore?: number
    ) => Promise<RadioPick | null>;
    playlist?: (
        filePath: string,
        limit?: number,
        explore?: number,
        pool?: string[]
    ) => Promise<RadioPick[]>;
}

const HISTORY_LIMIT = 20;
const DEFAULT_EXPLORE = 0.35;

function clampExplore(value: unknown, fallback: number): number {
    return Math.min(1, Math.max(0, typeof value === 'number' && Number.isFinite(value) ? value : fallback));
}

function resolveBridge(): RadioBridge | null {
    const api = (window as unknown as {electronAPI?: {radio?: RadioBridge}}).electronAPI;
    return api?.radio ?? null;
}

export class RadioPlanner {
    private readonly bridge: RadioBridge | null;
    private explore = getRadioExplore();
    private history: string[] = [];
    private cachedPath: string | null = null;
    private cachedFor: string | null = null;
    private preparing = false;
    private pendingRequest: {playlist: Track[]; currentIndex: number} | null = null;

    constructor(bridge: RadioBridge | null = resolveBridge()) {
        this.bridge = bridge;
        // 探索度由设置页滑杆控制，变化时清掉旧的预取缓存
        subscribeRadioExplore((value) => this.setExplore(value));
    }

    get available(): boolean {
        return this.bridge !== null;
    }

    setExplore(value: number): void {
        const clamped = clampExplore(value, DEFAULT_EXPLORE);
        if (clamped === this.explore) return;
        this.explore = clamped;
        // 探索度变了，缓存的下一首不再代表当前策略
        this.invalidate();
    }

    getExplore(): number {
        return this.explore;
    }

    resetHistory(): void {
        this.history = [];
        this.invalidate();
    }

    /** 同步取缓存的下一首索引；缓存缺失返回 -1，让队列退化为随机 */
    getNextIndex(playlist: Track[], currentIndex: number): number {
        const current = playlist[currentIndex];
        if (!current) return -1;

        if (this.cachedFor === current.filePath && this.cachedPath) {
            const index = playlist.findIndex((track) => track.filePath === this.cachedPath);
            if (index >= 0) return index;
        }

        // 缓存过期：顺手触发一次预取，本次先返回 -1
        this.prepare(playlist, currentIndex);
        return -1;
    }

    /** 曲目或播放列表变化后调用；重复调用是安全的（同曲同索引会去重） */
    prepare(playlist: Track[], currentIndex: number): void {
        if (!this.bridge) return;
        const current = playlist[currentIndex];
        if (!current) return;

        if (this.cachedFor === current.filePath && this.cachedPath) return;

        this.pendingRequest = {playlist, currentIndex};
        if (this.preparing) return;
        void this.drain();
    }

    /**
     * 生成整条电台播放计划（不重复的相似度顺序）。
     * 用一次 IPC 拿到完整链路，渲染端直接替换播放列表，队列面板即可显示真实顺序。
     */
    /**
     * `exploreOverride` 仅作用于这一次生成（请求级探索度，不读写全局 radio-explore 设置）；
     * 省略时沿用全局 explore。
     */
    async buildPlaylist(
        seedPath: string,
        limit?: number,
        pool?: string[],
        exploreOverride?: number | null
    ): Promise<RadioPick[]> {
        if (!this.bridge || !this.bridge.playlist || !seedPath) return [];
        try {
            const explore = typeof exploreOverride === 'number' && Number.isFinite(exploreOverride)
                ? clampExplore(exploreOverride, this.explore)
                : this.explore;
            return await this.bridge.playlist(seedPath, limit, explore, pool);
        } catch (error) {
            console.warn('⚠️ 相似电台播放计划生成失败:', error);
            return [];
        }
    }

    /** 记录一首刚刚开始播放的曲目，供历史惩罚使用 */
    recordPlayed(filePath: string): void {
        if (!filePath) return;
        this.history.push(filePath);
        if (this.history.length > HISTORY_LIMIT) {
            this.history.splice(0, this.history.length - HISTORY_LIMIT);
        }
    }

    private invalidate(): void {
        this.cachedPath = null;
        this.cachedFor = null;
    }

    private async drain(): Promise<void> {
        if (!this.bridge) return;
        this.preparing = true;
        try {
            while (this.pendingRequest) {
                const {playlist, currentIndex} = this.pendingRequest;
                this.pendingRequest = null;
                const current = playlist[currentIndex];
                if (!current) continue;

                try {
                    const pick = await this.bridge.next(current.filePath, this.history, this.explore);
                    if (!pick || !pick.path) continue;
                    this.cachedPath = pick.path;
                    this.cachedFor = current.filePath;
                } catch (error) {
                    console.warn('⚠️ 相似电台预取失败:', error);
                }
            }
        } finally {
            this.preparing = false;
        }
    }
}
