/**
 * 渲染端 Agent 写命令调度队列（A5，纯逻辑，不依赖 Electron / DOM）。
 *
 * 调度规则：
 * - 同一时刻最多执行一条写命令（保持 FIFO 串行，写操作不会互相踩踏）；
 * - 写命令分为两类：
 *   * transport：播放/传输控制（play / pause / toggle / next / previous / setMode / playTrack / jumpTo /
 *     queueMode=replace 的 playPlaylist）。新的 transport 命令会淘汰队列中尚未执行的旧 transport 命令
 *     （rejected：CANCELLED + details.reason="superseded"），并触发正在执行的 transport 命令的 AbortSignal，
 *     让其在安全点（如电台重排等待）提前结束；
 *   * independent：队列编辑（insertNext / removeFromQueue / queueMode=append|insertNext 的 playPlaylist）、
 *     参数调整（seek / setVolume）以及未来其它独立任务。它们不淘汰别人、也不被别人淘汰。
 * - 正在执行的命令不强行废弃，只触发 AbortSignal；命令自行决定在哪一步响应（目前仅电台重排等待响应）。
 * - cancelPending() 取消全部尚未执行的写命令（不中止正在执行的命令）。
 */

import {AgentCommandError} from './agentCommandError';

export type AgentWriteCategory = 'transport' | 'independent';
export type AgentWriteCancelReason = 'cancelled' | 'superseded' | 'stopped';

export interface AgentWriteCancelInfo {
    method: string;
    params: Record<string, unknown>;
    summary: Record<string, unknown>;
    reason: AgentWriteCancelReason;
    supersededBy?: string;
}

export interface AgentWriteExecContext {
    method: string;
    params: Record<string, unknown>;
    signal: AbortSignal;
}

export interface AgentWriteQueueOptions {
    execute: (context: AgentWriteExecContext) => Promise<unknown>;
    /** 待执行命令被取消（淘汰 / cancelPending / stop）时通知，供上层记录 cancelled operation 等 */
    onCancelled?: (info: AgentWriteCancelInfo) => void;
}

export interface CancelPendingResult {
    cancelledCount: number;
    cancelled: Record<string, unknown>[];
}

interface QueueEntry {
    id: number;
    method: string;
    params: Record<string, unknown>;
    category: AgentWriteCategory;
    controller: AbortController;
    summary: Record<string, unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
    started: boolean;
    settled: boolean;
}

function baseName(value: string): string {
    const parts = value.split(/[\\/]/);
    return parts[parts.length - 1] || value;
}

function describeTrackRef(track: unknown): string | undefined {
    if (!track || typeof track !== 'object') return undefined;
    const raw = track as {fileId?: unknown; filePath?: unknown; path?: unknown; fileName?: unknown; title?: unknown};
    if (typeof raw.fileId === 'string' && raw.fileId) return raw.fileId;
    if (typeof raw.fileName === 'string' && raw.fileName) return raw.fileName;
    if (typeof raw.filePath === 'string' && raw.filePath) return baseName(raw.filePath);
    if (typeof raw.path === 'string' && raw.path) return baseName(raw.path);
    if (typeof raw.title === 'string' && raw.title) return raw.title;
    return undefined;
}

function describeTarget(target: unknown): unknown {
    if (typeof target === 'number') return target;
    if (typeof target === 'string') return target.length > 80 ? baseName(target) : target;
    return undefined;
}

/**
 * 分类规则：只有“改变当前播放/模式/队列为空或替换”的传输意图可互相淘汰；
 * 队列编辑与参数设置属于独立任务（例如“下一首插播”不会被随后的一次“暂停”淘汰）。
 */
export function classifyAgentWriteMethod(method: string, params: Record<string, unknown>): AgentWriteCategory {
    switch (method) {
        case 'playback.play':
        case 'playback.pause':
        case 'playback.toggle':
        case 'playback.next':
        case 'playback.previous':
        case 'playback.setMode':
        case 'playback.playTrack':
        case 'playback.jumpTo':
            return 'transport';
        case 'playback.playPlaylist': {
            const queueMode = params.queueMode === undefined ? 'replace' : params.queueMode;
            return queueMode === 'append' || queueMode === 'insertNext' ? 'independent' : 'transport';
        }
        default:
            return 'independent';
    }
}

/** 被取消命令的轻量摘要（不回显完整曲目列表/路径） */
export function summarizeAgentWriteCommand(method: string, params: Record<string, unknown>): Record<string, unknown> {
    const summary: Record<string, unknown> = {method};
    switch (method) {
        case 'playback.playPlaylist': {
            summary.queueMode = params.queueMode === undefined ? 'replace' : params.queueMode;
            if (typeof params.mode === 'string') summary.mode = params.mode;
            if (Array.isArray(params.tracks)) summary.trackCount = params.tracks.length;
            if (typeof params.startIndex === 'number') summary.startIndex = params.startIndex;
            if (typeof params.operationId === 'string') summary.operationId = params.operationId;
            break;
        }
        case 'playback.playTrack': {
            summary.queueMode = params.queueMode === undefined ? 'insertNext' : params.queueMode;
            const track = describeTrackRef(params.track);
            if (track) summary.track = track;
            break;
        }
        case 'playback.insertNext': {
            summary.trackCount = Array.isArray(params.tracks)
                ? params.tracks.length
                : (params.track !== undefined ? 1 : 0);
            break;
        }
        case 'playback.jumpTo':
        case 'playback.removeFromQueue': {
            const target = describeTarget(params.target);
            if (target !== undefined) summary.target = target;
            break;
        }
        case 'playback.seek':
            if (typeof params.position === 'number') summary.position = params.position;
            break;
        case 'playback.setVolume':
            if (typeof params.volume === 'number') summary.volume = params.volume;
            break;
        case 'playback.setMode':
            if (typeof params.mode === 'string') summary.mode = params.mode;
            break;
        default:
            break;
    }
    return summary;
}

export class AgentWriteQueue {
    private readonly options: AgentWriteQueueOptions;
    private queue: QueueEntry[] = [];
    private active: QueueEntry | null = null;
    private nextId = 1;
    private stopped = false;

    constructor(options: AgentWriteQueueOptions) {
        this.options = options;
    }

    get pendingCount(): number {
        return this.queue.length;
    }

    get activeMethod(): string | null {
        return this.active?.method ?? null;
    }

    enqueue(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (this.stopped) {
            return Promise.reject(new AgentCommandError('RENDERER_UNAVAILABLE', '渲染端命令队列已停止'));
        }
        const category = classifyAgentWriteMethod(method, params);
        if (category === 'transport') {
            // 最新播放意图优先：先淘汰尚未执行的旧 transport 命令，再中止正在执行命令的可中止等待
            this.cancelQueued(entry => entry.category === 'transport', 'superseded', method);
            if (this.active && this.active.category === 'transport') {
                this.active.controller.abort();
            }
        }
        return new Promise<unknown>((resolve, reject) => {
            const entry: QueueEntry = {
                id: this.nextId++,
                method,
                params,
                category,
                controller: new AbortController(),
                summary: summarizeAgentWriteCommand(method, params),
                resolve,
                reject,
                started: false,
                settled: false
            };
            this.queue.push(entry);
            this.pump();
        });
    }

    /** 取消全部尚未执行的写命令；返回被取消数量与摘要（无待取消项时返回 0 与空数组） */
    cancelPending(): CancelPendingResult {
        const cancelled = this.cancelQueued(() => true, 'cancelled');
        return {cancelledCount: cancelled.length, cancelled};
    }

    /** 停止队列：拒绝全部待执行命令，并触发正在执行命令的 AbortSignal */
    stop(): void {
        this.stopped = true;
        this.cancelQueued(() => true, 'stopped');
        if (this.active) {
            this.active.controller.abort();
        }
    }

    resume(): void {
        this.stopped = false;
    }

    private cancelQueued(
        predicate: (entry: QueueEntry) => boolean,
        reason: AgentWriteCancelReason,
        supersededBy?: string
    ): Record<string, unknown>[] {
        const cancelled: QueueEntry[] = [];
        const remaining: QueueEntry[] = [];
        for (const entry of this.queue) {
            if (predicate(entry)) {
                cancelled.push(entry);
            } else {
                remaining.push(entry);
            }
        }
        this.queue = remaining;

        const summaries: Record<string, unknown>[] = [];
        for (const entry of cancelled) {
            const summary = {...entry.summary};
            summaries.push(summary);
            this.settle(entry, () => {
                const details: Record<string, unknown> = {...summary, reason};
                if (supersededBy) details.supersededBy = supersededBy;
                const message = reason === 'superseded'
                    ? `命令 ${entry.method} 已被更新的播放意图取代${supersededBy ? `（${supersededBy}）` : ''}`
                    : reason === 'stopped'
                        ? '渲染端已停止，待执行命令已取消'
                        : '命令已在执行前被取消';
                entry.reject(new AgentCommandError(
                    reason === 'stopped' ? 'RENDERER_UNAVAILABLE' : 'CANCELLED',
                    message,
                    details
                ));
            });
            if (this.options.onCancelled) {
                try {
                    this.options.onCancelled({
                        method: entry.method,
                        params: entry.params,
                        summary,
                        reason,
                        ...(supersededBy ? {supersededBy} : {})
                    });
                } catch (error) {
                    console.warn('⚠️ AgentWriteQueue: onCancelled 回调失败:', error instanceof Error ? error.message : String(error));
                }
            }
        }
        return summaries;
    }

    private pump(): void {
        if (this.stopped || this.active) return;
        const entry = this.queue.shift();
        if (!entry) return;
        entry.started = true;
        this.active = entry;
        void this.runEntry(entry);
    }

    private async runEntry(entry: QueueEntry): Promise<void> {
        try {
            const result = await this.options.execute({
                method: entry.method,
                params: entry.params,
                signal: entry.controller.signal
            });
            this.settle(entry, () => entry.resolve(result));
        } catch (error) {
            this.settle(entry, () => entry.reject(error));
        } finally {
            if (this.active === entry) {
                this.active = null;
            }
            this.pump();
        }
    }

    private settle(entry: QueueEntry, action: () => void): void {
        if (entry.settled) return;
        entry.settled = true;
        action();
    }
}
