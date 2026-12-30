/**
 * 播放状态 revision 跟踪与 `playback_wait_for_change` 的纯逻辑（A6，不依赖 Electron / DOM）。
 *
 * - revision 在本渲染会话内单调递增，初值 1；忽略 playback store 的 positionChanged tick；
 * - 切歌 / 播放暂停 / 播完自动切歌 / 队列变化（含数组引用变化）/ 模式变化 / 音量与时长变化都会递增；
 * - 等待者在 revision > sinceRevision 时立即被唤醒；超时返回 changed:false + 当前 revision/state；
 * - 连续调用不丢事件：只要当前 revision > sinceRevision 就立即返回 changed:true；
 * - stop() 清理订阅与所有定时器，并用结构化错误拒绝全部等待者，避免悬挂/泄漏。
 */

import type {Track} from '@api/types/track';
import {AgentCommandError} from './agentCommandError';
import type {PlaybackSnapshotSource} from './playbackStateMapper';

export const PLAYBACK_WAIT_DEFAULT_TIMEOUT_MS = 10000;
export const PLAYBACK_WAIT_MAX_TIMEOUT_MS = 25000;

export interface RevisionChangeLike {
    type?: unknown;
}

export interface PlaybackRevisionSource {
    getState(): Readonly<PlaybackSnapshotSource>;
    subscribe(listener: (state: Readonly<PlaybackSnapshotSource>, change: RevisionChangeLike) => void): () => void;
}

export interface PlaybackRevisionFingerprint {
    signature: string;
    /** 原队列数组引用：即使首尾与长度相同，中间元素变化/新数组也视为队列变化 */
    playlist: unknown;
}

export interface PlaybackRevisionTrackerOptions<TSnapshot> {
    buildSnapshot: (state: Readonly<PlaybackSnapshotSource>, revision: number) => TSnapshot;
    initialRevision?: number;
    /** 默认为只忽略 positionChanged */
    isRelevantChange?: (change: RevisionChangeLike) => boolean;
}

export interface PlaybackChangeWaitResult<TSnapshot> {
    changed: boolean;
    revision: number;
    state: TSnapshot;
}

export interface PlaybackWaitParams {
    sinceRevision: number;
    timeoutMs: number;
}

/** 校验 playback_wait_for_change 参数；非法时抛 INVALID_ARGUMENT（AgentCommandError） */
export function parsePlaybackWaitParams(sinceRevision: unknown, timeoutMs?: unknown): PlaybackWaitParams {
    if (typeof sinceRevision !== 'number' || !Number.isInteger(sinceRevision) || sinceRevision < 0) {
        throw new AgentCommandError(
            'INVALID_ARGUMENT',
            'sinceRevision 必须是 ≥ 0 的整数',
            {parameter: 'sinceRevision', sinceRevision}
        );
    }
    const resolvedTimeout = timeoutMs === undefined ? PLAYBACK_WAIT_DEFAULT_TIMEOUT_MS : timeoutMs;
    if (
        typeof resolvedTimeout !== 'number'
        || !Number.isInteger(resolvedTimeout)
        || resolvedTimeout < 0
        || resolvedTimeout > PLAYBACK_WAIT_MAX_TIMEOUT_MS
    ) {
        throw new AgentCommandError(
            'INVALID_ARGUMENT',
            `timeoutMs 必须是 0..${PLAYBACK_WAIT_MAX_TIMEOUT_MS} 的整数`,
            {parameter: 'timeoutMs', timeoutMs: resolvedTimeout}
        );
    }
    return {sinceRevision, timeoutMs: resolvedTimeout};
}

interface RevisionWaiter<TSnapshot> {
    sinceRevision: number;
    timer: ReturnType<typeof setTimeout> | null;
    resolve: (value: PlaybackChangeWaitResult<TSnapshot>) => void;
    reject: (error: unknown) => void;
    settled: boolean;
}

function trackSignatureKey(track: Track | null | undefined): string {
    if (!track) return '';
    const raw = track as Track & {path?: unknown; fileId?: unknown};
    const filePath = typeof raw.filePath === 'string' && raw.filePath
        ? raw.filePath
        : (typeof raw.path === 'string' ? raw.path : '');
    return [
        String(raw.fileId ?? ''),
        filePath,
        String(raw.title ?? ''),
        String(raw.artist ?? ''),
        String(raw.album ?? ''),
        String(raw.duration ?? '')
    ].join('\u0001');
}

/** 与 P0 的 revision 签名保持一致（isPlaying / 当前曲 / 索引 / 队列长度与首尾 / 模式 / 音量 / 时长） */
export function buildPlaybackRevisionFingerprint(
    state: Readonly<PlaybackSnapshotSource>
): PlaybackRevisionFingerprint {
    const playlist = Array.isArray(state.playlist) ? state.playlist : [];
    const first = playlist.length > 0 ? trackSignatureKey(playlist[0]) : '';
    const last = playlist.length > 0 ? trackSignatureKey(playlist[playlist.length - 1]) : '';
    const signature = [
        state.isPlaying === true ? '1' : '0',
        trackSignatureKey(state.currentTrack),
        String(state.currentIndex),
        String(playlist.length),
        first,
        last,
        String(state.playMode),
        String(state.volume),
        String(state.duration)
    ].join('\u0002');
    return {signature, playlist: state.playlist ?? null};
}

export class PlaybackRevisionTracker<TSnapshot> {
    private readonly source: PlaybackRevisionSource;
    private readonly options: PlaybackRevisionTrackerOptions<TSnapshot>;
    private revisionValue: number;
    private lastFingerprint: PlaybackRevisionFingerprint | null = null;
    private unsubscribe: (() => void) | null = null;
    private started = false;
    private readonly waiters = new Set<RevisionWaiter<TSnapshot>>();

    constructor(source: PlaybackRevisionSource, options: PlaybackRevisionTrackerOptions<TSnapshot>) {
        this.source = source;
        this.options = options;
        this.revisionValue = Math.max(1, Math.floor(options.initialRevision ?? 1));
    }

    start(): void {
        if (this.started) return;
        this.lastFingerprint = buildPlaybackRevisionFingerprint(this.source.getState());
        this.unsubscribe = this.source.subscribe((state, change) => this.handleStateChange(state, change));
        this.started = true;
    }

    stop(): void {
        this.started = false;
        if (this.unsubscribe) {
            try {
                this.unsubscribe();
            } catch (error) {
                console.warn('⚠️ PlaybackRevisionTracker: 取消状态订阅失败:', error);
            }
            this.unsubscribe = null;
        }
        for (const waiter of Array.from(this.waiters)) {
            this.settle(waiter, () => waiter.reject(new AgentCommandError(
                'RENDERER_UNAVAILABLE',
                '渲染端正在停止，等待播放状态变化已取消',
                {phase: 'wait-for-change'}
            )));
        }
        this.waiters.clear();
    }

    getRevision(): number {
        return this.revisionValue;
    }

    getSnapshot(): TSnapshot {
        return this.options.buildSnapshot(this.source.getState(), this.revisionValue);
    }

    waitForChange(
        sinceRevision: number,
        timeoutMs: number = PLAYBACK_WAIT_DEFAULT_TIMEOUT_MS
    ): Promise<PlaybackChangeWaitResult<TSnapshot>> {
        let parsed: PlaybackWaitParams;
        try {
            parsed = parsePlaybackWaitParams(sinceRevision, timeoutMs);
        } catch (error) {
            return Promise.reject(error);
        }
        sinceRevision = parsed.sinceRevision;
        timeoutMs = parsed.timeoutMs;
        if (!this.started) {
            return Promise.reject(new AgentCommandError('RENDERER_NOT_READY', '播放状态跟踪尚未启动'));
        }
        if (this.revisionValue > sinceRevision) {
            return Promise.resolve({
                changed: true,
                revision: this.revisionValue,
                state: this.getSnapshot()
            });
        }
        if (timeoutMs === 0) {
            return Promise.resolve({
                changed: false,
                revision: this.revisionValue,
                state: this.getSnapshot()
            });
        }
        return new Promise<PlaybackChangeWaitResult<TSnapshot>>((resolve, reject) => {
            const waiter: RevisionWaiter<TSnapshot> = {
                sinceRevision,
                timer: null,
                resolve,
                reject,
                settled: false
            };
            waiter.timer = setTimeout(() => {
                this.settle(waiter, () => waiter.resolve({
                    changed: this.revisionValue > sinceRevision,
                    revision: this.revisionValue,
                    state: this.getSnapshot()
                }));
            }, timeoutMs);
            this.waiters.add(waiter);
        });
    }

    private isRelevantChange(change: RevisionChangeLike): boolean {
        if (this.options.isRelevantChange) {
            return this.options.isRelevantChange(change);
        }
        return change?.type !== 'positionChanged';
    }

    private handleStateChange(state: Readonly<PlaybackSnapshotSource>, change: RevisionChangeLike): void {
        if (!this.started || !this.isRelevantChange(change)) return;
        const fingerprint = buildPlaybackRevisionFingerprint(state);
        const previous = this.lastFingerprint;
        if (
            previous
            && previous.signature === fingerprint.signature
            && previous.playlist === fingerprint.playlist
        ) {
            return;
        }
        this.lastFingerprint = fingerprint;
        this.revisionValue += 1;
        const revision = this.revisionValue;
        for (const waiter of Array.from(this.waiters)) {
            if (revision > waiter.sinceRevision) {
                this.settle(waiter, () => waiter.resolve({
                    changed: true,
                    revision,
                    state: this.options.buildSnapshot(state, revision)
                }));
            }
        }
    }

    private settle(waiter: RevisionWaiter<TSnapshot>, action: () => void): void {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer !== null) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
        }
        this.waiters.delete(waiter);
        action();
    }
}
