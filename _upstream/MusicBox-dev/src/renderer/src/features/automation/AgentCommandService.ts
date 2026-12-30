/**
 * 渲染端 Agent 命令服务：接收主进程经 preload 转发的请求，按 method 分发给现有播放控制层。
 *
 * 约定（docs/33 §5.3 + docs/35 P0 A1–A4 + P1 A5/A6）：
 * - 写命令经带类别的串行队列执行（agentCommandQueue.ts）：新的播放控制类（transport）命令淘汰尚未执行的旧
 *   transport 命令、并中止正在执行命令的可中止等待；队列编辑/参数调整等独立任务不参与淘汰；
 * - `playback.getState` / `playback.getOperation` / `playback.cancelPending` 直接处理，不排队；
 *   `playback.waitForChange` 在渲染端等待 revision 变化（playbackRevision.ts），一次桥往返；
 * - 状态一律以 `playbackStoreProvider.getState()` 为准，不读主进程缓存。
 * - 只有 AppLifecycleController 完成启动恢复后调用 `notifyReady()`，此前所有请求返回 RENDERER_NOT_READY。
 * - 播放器调用只走现有 PlaybackController / MusicBoxAPI / radioExploreStore，不新造播放逻辑。
 * - revision：由 PlaybackRevisionTracker 订阅 PlaybackStore，忽略 positionChanged，从 1 起单调递增。
 * - 电台重排：新的 transport 命令到达/队列类命令执行时调用 api.invalidateRadioReorders() 作废旧代次；
 *   正在等待电台重排的命令通过 AbortSignal 提前结束，旧重排不得稍后覆盖队列。
 * - operation：playlist_play 的操作记录保存在渲染进程内存（最多 100 条、TTL 2h），可经 playback.getOperation 查询。
 */

import type {PlayMode} from '@api/types/playback';
import type {Track} from '@api/types/track';
import {api} from '@api/api';
import type {RadioReorderOutcome, RadioReorderWaitResult} from '@api/MusicBoxAPI';
import {playbackController} from '@/features/playback/PlaybackController';
import {playbackStoreProvider} from '@/features/playback/service/PlaybackStoreProvider';
import {favoriteTracksStore} from '@/features/playback/service/FavoriteTracksStore';
import {recentPlaybackHistoryService} from '@/features/playback/service/RecentPlaybackHistoryService';
import {coverLookupService} from '@/features/mediaAssets/service/CoverLookupService';
import {lyricsLookupService} from '@/features/mediaAssets/service/LyricsLookupService';
import type {PlaybackState} from '@/features/playback/PlaybackStore';
import {
    findQueueIndexByReference,
    findQueueIndexByTrack
} from '@/features/playback/domain/queueOperations';
import {getRadioExplore, setRadioExplore} from '@/features/radio/radioExploreStore';
import {AgentCommandError} from './agentCommandError';
import {AgentWriteQueue, classifyAgentWriteMethod} from './agentCommandQueue';
import type {AgentWriteCancelInfo, CancelPendingResult} from './agentCommandQueue';
import {PlaybackRevisionTracker, parsePlaybackWaitParams} from './playbackRevision';
import type {PlaybackChangeWaitResult} from './playbackRevision';
import {
    AGENT_PLAY_MODES,
    DEFAULT_AGENT_QUEUE_LIMIT,
    DEFAULT_AGENT_UPCOMING_LIMIT,
    MAX_AGENT_QUEUE_LIMIT,
    MAX_AGENT_UPCOMING_LIMIT,
    buildAgentPlaybackState,
    isAgentPlayMode
} from './playbackStateMapper';
import type {AgentPlaybackState} from './playbackStateMapper';
import type {CoverResult, LyricsResult} from '@api/types';

export type {AgentPlaybackState, AgentTrackSummary, AgentUpcomingMode} from './playbackStateMapper';
export {AgentCommandError} from './agentCommandError';

/** 电台重排等待上限（与 docs/33 §3.2 约定一致） */
const RADIO_REORDER_TIMEOUT_MS = 10000;
/** 电台重排首次等待超时后，后台继续等待的上限（A4） */
const RADIO_REORDER_BACKGROUND_TIMEOUT_MS = 60000;
/** 播放/暂停后等待 store 反映期望状态的上限；超时不报错，返回读取到的实际状态 */
const STATE_SETTLE_TIMEOUT_MS = 800;
/** next/previous 因 _trackSwitchLock 返回 false 时的重试间隔 */
const TRACK_STEP_RETRY_DELAY_MS = 300;
/** operation 记录 TTL（至少 1h；这里取 2h） */
const OPERATION_TTL_MS = 2 * 60 * 60 * 1000;
/** operation 记录最多保留条数 */
const OPERATION_MAX = 100;
/** B2：歌词片段上限（与主进程 libraryTrackAssets.MAX_TRACK_LYRICS_CHARS 保持一致） */
const MAX_TRACK_LYRICS_CHARS = 4000;
/** B2：渲染端封面/歌词查找各自的等待上限（超出则按 null 返回，避免桥请求被网络源拖死） */
const TRACK_ASSETS_COVER_TIMEOUT_MS = 8000;
const TRACK_ASSETS_LYRICS_TIMEOUT_MS = 10000;
const MAX_COVER_URL_LENGTH = 2048;

const WRITE_METHODS = new Set<string>([
    'playback.play',
    'playback.pause',
    'playback.toggle',
    'playback.next',
    'playback.previous',
    'playback.seek',
    'playback.setVolume',
    'playback.setMode',
    'playback.playPlaylist',
    'playback.playTrack',
    'playback.insertNext',
    'playback.jumpTo',
    'playback.removeFromQueue',
    'library.setFavorite'
]);

export interface AgentRadioInfo {
    applied: boolean;
    explore: number;
    poolCount: number;
    chainCount: number;
    /** 仅未生效时给出原因（如 queue-too-short / empty-picks / already-radio / not-triggered） */
    reason?: string;
}

export interface AgentCommandErrorPayload {
    code: string;
    message: string;
    details?: unknown;
}

export type PlaylistQueueMode = 'replace' | 'append' | 'insertNext';
export type OperationStatus = 'pending' | 'completed' | 'failed' | 'cancelled';

/** A4：playlist_play 的渲染进程内存操作记录 */
export interface PlaylistOperationRecord {
    operationId: string;
    method: 'playlist_play';
    queueMode: PlaylistQueueMode;
    status: OperationStatus;
    startedAt: number;
    finishedAt?: number;
    state?: AgentPlaybackState;
    radio?: AgentRadioInfo;
    warnings?: string[];
    error?: AgentCommandErrorPayload;
}

type AgentBridgeRespondPayload =
    | { id: string; ok: true; result: unknown }
    | { id: string; ok: false; error: AgentCommandErrorPayload };

interface RadioAttempt {
    timedOut: boolean;
    /** 等待被 AbortSignal / 代次失效中止（命令被更新的播放意图取代） */
    aborted?: boolean;
    beforeRevision: number;
    radio: AgentRadioInfo | null;
    state?: AgentPlaybackState;
}

export class AgentCommandService {
    private started = false;
    private ready = false;
    private unsubscribe: (() => void) | null = null;
    private writeQueue: AgentWriteQueue | null = null;
    private revisionTracker: PlaybackRevisionTracker<AgentPlaybackState> | null = null;

    private readonly operations = new Map<string, PlaylistOperationRecord>();

    start(): void {
        if (this.started) return;
        const bridge = this.getBridge();
        if (!bridge) {
            console.warn('⚠️ AgentCommandService: window.electronAPI.agentBridge 不可用，未启动');
            return;
        }
        this.started = true;
        this.initRevisionTracking();
        if (!this.writeQueue) {
            this.writeQueue = new AgentWriteQueue({
                execute: (context) => this.dispatchWrite(context.method, context.params, context.signal),
                onCancelled: (info) => this.recordCancelledPendingWrite(info)
            });
        } else {
            this.writeQueue.resume();
        }
        this.unsubscribe = bridge.onRequest((request) => {
            void this.handleRequest(request);
        });
        console.log('🤖 AgentCommandService: 已开始监听主进程请求');
    }

    stop(): void {
        if (this.writeQueue) {
            this.writeQueue.stop();
        }
        if (this.revisionTracker) {
            this.revisionTracker.stop();
        }
        if (this.unsubscribe) {
            try {
                this.unsubscribe();
            } catch (error) {
                console.warn('⚠️ AgentCommandService: 取消监听失败:', error);
            }
            this.unsubscribe = null;
        }
        this.started = false;
        this.ready = false;
    }

    /** 启动恢复完成后由 AppLifecycleController 调用：放行命令并通知主进程 ready */
    notifyReady(): void {
        this.ready = true;
        try {
            this.getBridge()?.notifyReady();
        } catch (error) {
            console.warn('⚠️ AgentCommandService: 通知主进程 ready 失败:', error);
        }
    }

    isReady(): boolean {
        return this.ready;
    }

    private getBridge() {
        if (typeof window === 'undefined') return undefined;
        return window.electronAPI?.agentBridge;
    }

    private async handleRequest(request: { id: string; method: string; params: unknown }): Promise<void> {
        const id = typeof request?.id === 'string' ? request.id : '';
        if (!id) return;

        try {
            if (!this.ready) {
                throw new AgentCommandError('RENDERER_NOT_READY', '渲染进程尚未完成启动与播放状态恢复');
            }

            const method = typeof request.method === 'string' ? request.method : '';
            if (method === 'playback.getState') {
                const params = this.asObject(request.params);
                const result = this.commandGetState(params);
                this.respond({id, ok: true, result});
                return;
            }
            if (method === 'playback.getOperation') {
                const params = this.asObject(request.params);
                const result = this.commandGetOperation(params);
                this.respond({id, ok: true, result});
                return;
            }
            if (method === 'playback.waitForChange') {
                const params = this.asObject(request.params);
                const result = await this.commandWaitForChange(params);
                this.respond({id, ok: true, result});
                return;
            }
            if (method === 'playback.cancelPending') {
                // 立即取消尚未执行的待处理写命令；不排在当前执行中的命令后面
                this.asObject(request.params);
                const result = this.commandCancelPending();
                this.respond({id, ok: true, result});
                return;
            }
            if (method === 'library.getFavorites') {
                this.respond({id, ok: true, result: this.commandGetFavorites()});
                return;
            }
            if (method === 'library.getRecent') {
                this.respond({id, ok: true, result: this.commandGetRecent()});
                return;
            }
            if (method === 'library.getTrackAssets') {
                const params = this.asObject(request.params);
                const result = await this.commandGetTrackAssets(params);
                this.respond({id, ok: true, result});
                return;
            }
            if (!WRITE_METHODS.has(method)) {
                throw new AgentCommandError('NOT_FOUND', `未知的渲染端命令: ${method || '(empty)'}`);
            }

            const params = this.asObject(request.params);
            const result = await this.enqueueWrite(method, params);
            this.respond({id, ok: true, result});
        } catch (error) {
            const payload = this.toErrorPayload(error);
            this.respond({id, ok: false, error: payload});
        }
    }

    private respond(payload: AgentBridgeRespondPayload): void {
        const bridge = this.getBridge();
        if (!bridge) return;
        try {
            bridge.respond(payload);
        } catch (error) {
            console.warn('⚠️ AgentCommandService: 回报响应失败:', error);
        }
    }

    private enqueueWrite(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (!this.writeQueue) {
            return Promise.reject(new AgentCommandError('RENDERER_UNAVAILABLE', '渲染端命令队列尚未启动'));
        }
        if (classifyAgentWriteMethod(method, params) === 'transport') {
            // 新的播放控制意图一到就立即使旧电台重排作废（即使旧命令仍在等待中）
            this.invalidateRadioReorders();
        }
        return this.writeQueue.enqueue(method, params);
    }

    private invalidateRadioReorders(): void {
        try {
            api.invalidateRadioReorders();
        } catch (error) {
            console.warn('⚠️ AgentCommandService: 作废旧电台重排失败:', error);
        }
    }

    private async dispatchWrite(
        method: string,
        params: Record<string, unknown>,
        signal: AbortSignal
    ): Promise<unknown> {
        switch (method) {
            case 'playback.play':
                return await this.commandPlay();
            case 'playback.pause':
                return await this.commandPause();
            case 'playback.toggle':
                return await this.commandToggle();
            case 'playback.next':
                return await this.commandStep('next');
            case 'playback.previous':
                return await this.commandStep('previous');
            case 'playback.seek':
                return await this.commandSeek(params);
            case 'playback.setVolume':
                return await this.commandSetVolume(params);
            case 'playback.setMode':
                return await this.commandSetMode(params, signal);
            case 'playback.playPlaylist':
                return await this.commandPlayPlaylist(params, signal);
            case 'playback.playTrack':
                return await this.commandPlayTrack(params);
            case 'playback.insertNext':
                return await this.commandInsertNext(params);
            case 'playback.jumpTo':
                return await this.commandJumpTo(params);
            case 'playback.removeFromQueue':
                return await this.commandRemoveFromQueue(params);
            case 'library.setFavorite':
                return await this.commandSetFavorite(params);
            default:
                throw new AgentCommandError('NOT_FOUND', `未知的渲染端命令: ${method}`);
        }
    }

    // ---------------------------------------------------------------------
    // revision（A2）：订阅 PlaybackStore，忽略 position 的状态签名比较
    // ---------------------------------------------------------------------

    private initRevisionTracking(): void {
        if (!this.revisionTracker) {
            this.revisionTracker = new PlaybackRevisionTracker<AgentPlaybackState>({
                getState: () => playbackStoreProvider.getState(),
                subscribe: (listener) => playbackStoreProvider.getStore().subscribe((state, change) => listener(state, change))
            }, {
                buildSnapshot: (state, revision) => buildAgentPlaybackState(state, {
                    revision,
                    upcomingLimit: DEFAULT_AGENT_UPCOMING_LIMIT
                }),
                initialRevision: 1
            });
        }
        this.revisionTracker.start();
    }

    // ---------------------------------------------------------------------
    // 读状态
    // ---------------------------------------------------------------------

    private commandGetState(params: Record<string, unknown>): AgentPlaybackState {
        if (params.includeQueue !== undefined && typeof params.includeQueue !== 'boolean') {
            throw new AgentCommandError('INVALID_ARGUMENT', 'includeQueue 必须是布尔值');
        }
        let queueLimit = DEFAULT_AGENT_QUEUE_LIMIT;
        if (params.queueLimit !== undefined) {
            if (
                typeof params.queueLimit !== 'number'
                || !Number.isInteger(params.queueLimit)
                || params.queueLimit < 1
                || params.queueLimit > MAX_AGENT_QUEUE_LIMIT
            ) {
                throw new AgentCommandError('INVALID_ARGUMENT', `queueLimit 必须是 1..${MAX_AGENT_QUEUE_LIMIT} 的整数`);
            }
            queueLimit = params.queueLimit;
        }
        let upcomingLimit = DEFAULT_AGENT_UPCOMING_LIMIT;
        if (params.upcomingLimit !== undefined) {
            if (
                typeof params.upcomingLimit !== 'number'
                || !Number.isInteger(params.upcomingLimit)
                || params.upcomingLimit < 0
                || params.upcomingLimit > MAX_AGENT_UPCOMING_LIMIT
            ) {
                throw new AgentCommandError('INVALID_ARGUMENT', `upcomingLimit 必须是 0..${MAX_AGENT_UPCOMING_LIMIT} 的整数`);
            }
            upcomingLimit = params.upcomingLimit;
        }
        return this.snapshot({
            includeQueue: params.includeQueue === true,
            queueLimit,
            upcomingLimit
        });
    }

    private commandGetOperation(params: Record<string, unknown>): PlaylistOperationRecord {
        const operationId = params.operationId;
        if (typeof operationId !== 'string' || !operationId) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'operationId 必须是非空字符串');
        }
        this.pruneOperations();
        const record = this.operations.get(operationId);
        if (!record) {
            throw new AgentCommandError('NOT_FOUND', 'Operation not found or expired', {operationId});
        }
        return this.cloneOperation(record);
    }

    /** A6：等待 revision > sinceRevision 或超时；等待全程在渲染端进行（一次桥往返） */
    private async commandWaitForChange(
        params: Record<string, unknown>
    ): Promise<PlaybackChangeWaitResult<AgentPlaybackState>> {
        const {sinceRevision, timeoutMs} = parsePlaybackWaitParams(params.sinceRevision, params.timeoutMs);
        if (!this.revisionTracker) {
            throw new AgentCommandError('RENDERER_NOT_READY', '播放状态跟踪尚未启动');
        }
        return await this.revisionTracker.waitForChange(sinceRevision, timeoutMs);
    }

    /** A5：取消全部尚未执行的待处理写命令（不中止正在执行的命令） */
    private commandCancelPending(): CancelPendingResult {
        if (!this.writeQueue) {
            return {cancelledCount: 0, cancelled: []};
        }
        return this.writeQueue.cancelPending();
    }

    /** 待执行命令被淘汰/取消/停止时，为尚未创建记录的 playlist_play 补一条 cancelled/failed 记录 */
    private recordCancelledPendingWrite(info: AgentWriteCancelInfo): void {
        if (info.method !== 'playback.playPlaylist') return;
        const operationId = info.params.operationId;
        if (typeof operationId !== 'string' || !operationId) return;
        if (this.operations.has(operationId)) return;
        const rawQueueMode = info.params.queueMode;
        const queueMode: PlaylistQueueMode = rawQueueMode === 'append' || rawQueueMode === 'insertNext'
            ? rawQueueMode
            : 'replace';
        const now = Date.now();
        const stopped = info.reason === 'stopped';
        const message = info.reason === 'superseded'
            ? '命令在开始执行前被更新的播放意图取代'
            : stopped
                ? '渲染端已停止，命令未执行'
                : '命令在开始执行前被 playback_cancel_pending 取消';
        this.registerOperation({
            operationId,
            method: 'playlist_play',
            queueMode,
            status: stopped ? 'failed' : 'cancelled',
            startedAt: now,
            finishedAt: now,
            state: this.snapshot(),
            error: {
                code: stopped ? 'RENDERER_UNAVAILABLE' : 'CANCELLED',
                message,
                details: {
                    reason: info.reason,
                    method: info.method,
                    ...(info.supersededBy ? {supersededBy: info.supersededBy} : {}),
                    operationId
                }
            }
        });
    }


    // ---------------------------------------------------------------------
    // B1/B2：收藏、最近播放与单曲封面/歌词（数据源保持在渲染端）
    // ---------------------------------------------------------------------

    private commandGetFavorites(): {paths: string[]} {
        return {paths: favoriteTracksStore.getPaths()};
    }

    private commandGetRecent(): {items: Array<Record<string, unknown>>} {
        const rawHistory = recentPlaybackHistoryService.loadHistory();
        const items: Array<Record<string, unknown>> = [];
        for (const entry of Array.isArray(rawHistory) ? rawHistory : []) {
            const raw = entry as unknown as Record<string, unknown>;
            const filePath = typeof raw.filePath === 'string' ? raw.filePath : '';
            if (!filePath.trim()) continue;
            items.push({
                fileId: typeof raw.fileId === 'string' && raw.fileId ? raw.fileId : null,
                filePath,
                fileName: typeof raw.fileName === 'string' && raw.fileName
                    ? raw.fileName
                    : this.basenameOf(filePath),
                title: typeof raw.title === 'string' ? raw.title : '',
                artist: typeof raw.artist === 'string' ? raw.artist : '',
                album: typeof raw.album === 'string' ? raw.album : '',
                duration: typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : 0,
                playTime: typeof raw.playTime === 'number' && Number.isFinite(raw.playTime) ? raw.playTime : null
            });
        }
        return {items};
    }

    private async commandSetFavorite(params: Record<string, unknown>): Promise<{favorite: boolean; count: number}> {
        const filePath = params.filePath;
        if (typeof filePath !== 'string' || filePath.trim().length === 0) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'filePath 必须是非空字符串');
        }
        if (typeof params.favorite !== 'boolean') {
            throw new AgentCommandError('INVALID_ARGUMENT', 'favorite 必须是布尔值');
        }
        // setFavorite 内部会写入 favoriteTrackPaths 并通知订阅者（Player 刷新红心按钮）
        return favoriteTracksStore.setFavorite(filePath, params.favorite);
    }

    private async commandGetTrackAssets(params: Record<string, unknown>): Promise<{
        cover: Record<string, unknown> | null;
        lyrics: Record<string, unknown> | null;
    }> {
        const rawTrack = params.track;
        if (!rawTrack || typeof rawTrack !== 'object' || Array.isArray(rawTrack)) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'track 必须是曲目对象');
        }
        const record = rawTrack as Record<string, unknown>;
        const filePath = typeof record.filePath === 'string' ? record.filePath : '';
        if (filePath.trim().length === 0) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'track.filePath 必须是非空字符串');
        }
        const title = typeof record.title === 'string' ? record.title : '';
        const artist = typeof record.artist === 'string' ? record.artist : '';
        const album = typeof record.album === 'string' ? record.album : '';

        const [cover, lyrics] = await Promise.all([
            this.lookupCoverAsset(title, artist, album, filePath),
            this.lookupLyricsAsset(title, artist, album, filePath)
        ]);
        return {cover, lyrics};
    }

    private async lookupCoverAsset(
        title: string,
        artist: string,
        album: string,
        filePath: string
    ): Promise<Record<string, unknown> | null> {
        const result = await this.withTimeout<CoverResult | null>(
            coverLookupService.getCover(title, artist, album, filePath).catch((error) => {
                console.warn('⚠️ AgentCommandService: 封面查找失败:', error);
                return null;
            }),
            TRACK_ASSETS_COVER_TIMEOUT_MS,
            null
        );
        return result ? this.mapCoverResult(result) : null;
    }

    private mapCoverResult(result: CoverResult): Record<string, unknown> | null {
        const type = typeof result.type === 'string' ? result.type : null;
        const source = this.resolveCoverSource(result.source, type);
        if (!source) return null;
        const rawUrl = typeof result.imageUrl === 'string' ? result.imageUrl.trim() : '';
        // blob:/data: 等渲染进程临时 URL 对 API 调用方无意义且可能很大，只保留可服务 URL
        const url = rawUrl && rawUrl.length <= MAX_COVER_URL_LENGTH && /^(?:https?|file):\/\//i.test(rawUrl)
            ? rawUrl
            : null;
        return {
            source,
            type,
            filePath: typeof result.filePath === 'string' && result.filePath ? result.filePath : null,
            url,
            format: typeof result.format === 'string' ? result.format : null,
            mimeType: typeof result.mimeType === 'string' ? result.mimeType : null,
            size: typeof result.size === 'number' && Number.isFinite(result.size) ? result.size : null
        };
    }

    private resolveCoverSource(source: unknown, type: string | null): string | null {
        const rawSource = typeof source === 'string' ? source.toLowerCase() : '';
        if (rawSource === 'manual') return 'manual';
        if (rawSource === 'embedded' || rawSource === 'embedded-cover') return 'embedded';
        if (rawSource === 'local' || rawSource === 'local-cache') return 'local';
        if (rawSource === 'network' || rawSource === 'api') return 'network';
        const rawType = (type || '').toLowerCase();
        if (rawType === 'embedded') return 'embedded';
        if (rawType === 'local-file') return 'local';
        if (rawType === 'blob' || rawType === 'url') return 'network';
        return null;
    }

    private async lookupLyricsAsset(
        title: string,
        artist: string,
        album: string,
        filePath: string
    ): Promise<Record<string, unknown> | null> {
        // 与播放器 LyricsContentService.canLoadTrackLyrics 口径一致：缺标题或艺术家不查歌词
        if (!title.trim() || !artist.trim()) return null;
        const result = await this.withTimeout<LyricsResult | null>(
            lyricsLookupService.getLyrics(title, artist, album, filePath).catch((error) => {
                console.warn('⚠️ AgentCommandService: 歌词查找失败:', error);
                return null;
            }),
            TRACK_ASSETS_LYRICS_TIMEOUT_MS,
            null
        );
        if (!result || result.success === false) return null;
        const rawContent = typeof result.content === 'string' && result.content
            ? result.content
            : (typeof result.lrc === 'string' ? result.lrc : '');
        if (!rawContent.trim()) return null;
        const format = this.detectLyricsFormat(result.format, rawContent);
        const totalLength = rawContent.length;
        const truncated = totalLength > MAX_TRACK_LYRICS_CHARS;
        return {
            source: typeof result.source === 'string' && result.source ? result.source : 'unknown',
            format,
            content: truncated ? rawContent.slice(0, MAX_TRACK_LYRICS_CHARS) : rawContent,
            totalLength,
            truncated
        };
    }

    private detectLyricsFormat(format: unknown, content: string): 'lrc' | 'ttml' | 'plain' {
        if (format === 'lrc' || format === 'ttml' || format === 'plain') {
            return format;
        }
        if (/<(?:\/)?(?:tt|ttml|body|div|p)(?:\s|>)/i.test(content)) return 'ttml';
        if (/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(content)) return 'lrc';
        return 'plain';
    }

    private withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
        return new Promise<T>((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                resolve(fallback);
            }, Math.max(0, timeoutMs));
            promise.then(
                (value) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    resolve(value);
                },
                () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    resolve(fallback);
                }
            );
        });
    }

    private basenameOf(filePath: string): string {
        const parts = filePath.split(/[\\/]/);
        return parts[parts.length - 1] || filePath;
    }

    private snapshot(options: {
        includeQueue?: boolean;
        queueLimit?: number;
        upcomingLimit?: number;
    } = {}): AgentPlaybackState {
        return buildAgentPlaybackState(playbackStoreProvider.getState(), {
            ...options,
            revision: this.revisionTracker ? this.revisionTracker.getRevision() : 1
        });
    }

    private countPlayableQueuePaths(): number {
        const playlist = playbackStoreProvider.getState().playlist ?? [];
        let count = 0;
        for (const track of playlist) {
            const raw = track as Track & {path?: unknown};
            const filePath = typeof raw.filePath === 'string' && raw.filePath
                ? raw.filePath
                : (typeof raw.path === 'string' ? raw.path : '');
            if (filePath) count += 1;
        }
        return count;
    }

    // ---------------------------------------------------------------------
    // 写命令：播放控制
    // ---------------------------------------------------------------------

    private async commandPlay(): Promise<AgentPlaybackState> {
        const before = playbackStoreProvider.getState();
        if (before.isPlaying) {
            // 幂等：已经在播放
            await this.tick();
            return this.snapshot();
        }
        if (!before.currentTrack && (!before.playlist || before.playlist.length === 0)) {
            throw new AgentCommandError('QUEUE_EMPTY', '播放队列为空，无法播放', {state: this.snapshot()});
        }

        const ok = await playbackController.play();
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '开始播放失败', {step: 'play', state: this.snapshot()});
        }
        await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
        await this.tick();
        return this.snapshot();
    }

    private async commandPause(): Promise<AgentPlaybackState> {
        const before = playbackStoreProvider.getState();
        if (!before.isPlaying) {
            // 幂等：当前并未在播放（暂停/停止均由 isPlaying=false 表示）
            await this.tick();
            return this.snapshot();
        }

        const ok = await playbackController.pause();
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '暂停播放失败', {step: 'pause', state: this.snapshot()});
        }
        await this.waitForState((state) => state.isPlaying === false, STATE_SETTLE_TIMEOUT_MS);
        await this.tick();
        return this.snapshot();
    }

    private async commandToggle(): Promise<AgentPlaybackState> {
        // 等价于 PlaybackController.toggleCurrentPlayback 的实现（看 isPlaying 决定 play/pause），
        // 但直接分支可避免它的 100ms 重入锁在串行队列连续调用时误报失败。
        const state = playbackStoreProvider.getState();
        return state.isPlaying ? await this.commandPause() : await this.commandPlay();
    }

    private async commandStep(step: 'next' | 'previous'): Promise<AgentPlaybackState> {
        const invoke = async (): Promise<boolean> => (
            step === 'next' ? await playbackController.nextTrack() : await playbackController.previousTrack()
        );

        let ok = await invoke();
        if (!ok) {
            // next/previous 内部有 _trackSwitchLock，重入会直接返回 false：等约 300ms 重试一次
            await this.delay(TRACK_STEP_RETRY_DELAY_MS);
            ok = await invoke();
        }
        if (!ok) {
            throw new AgentCommandError(
                'PLAYBACK_FAILED',
                step === 'next' ? '切换到下一首失败' : '切换到上一首失败',
                {step, state: this.snapshot()}
            );
        }
        await this.tick();
        return this.snapshot();
    }

    private async commandSeek(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const position = params.position;
        if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'position 必须是非负数字（秒）');
        }

        const ok = await playbackController.seek(position);
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '跳转播放位置失败', {
                step: 'seek',
                position,
                state: this.snapshot()
            });
        }
        await this.tick();
        return this.snapshot();
    }

    private async commandSetVolume(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const volume = params.volume;
        if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'volume 必须是 0..1 之间的数字');
        }

        const ok = await playbackController.setVolume(volume);
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '设置音量失败', {
                step: 'setVolume',
                volume,
                state: this.snapshot()
            });
        }
        await this.tick();
        return this.snapshot();
    }

    // ---------------------------------------------------------------------
    // 写命令：模式
    // ---------------------------------------------------------------------

    private async commandSetMode(
        params: Record<string, unknown>,
        signal: AbortSignal
    ): Promise<{state: AgentPlaybackState; radio?: AgentRadioInfo}> {
        const mode = this.requireMode(params.mode);
        const beforeMode = playbackStoreProvider.getState().playMode;

        if (mode !== 'radio') {
            const ok = playbackController.setPlayMode(mode);
            if (!ok) {
                throw new AgentCommandError('PLAYBACK_FAILED', `切换播放模式失败: ${mode}`, {
                    step: 'setMode',
                    mode,
                    state: this.snapshot()
                });
            }
            await this.tick();
            return {state: this.snapshot()};
        }

        if (beforeMode === 'radio') {
            // 现有 setPlayMode 仅在「从非电台切入」时触发重排；已在电台时不会重新生成队列
            await this.tick();
            return {
                state: this.snapshot(),
                radio: {
                    applied: false,
                    explore: getRadioExplore(),
                    poolCount: this.countPlayableQueuePaths(),
                    chainCount: 0,
                    reason: 'already-radio'
                }
            };
        }

        const radio = await this.enterRadioAndWait(signal);
        await this.tick();
        return {state: this.snapshot(), radio};
    }

    // ---------------------------------------------------------------------
    // 写命令：队列操作（A1）
    // ---------------------------------------------------------------------

    private async commandInsertNext(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const tracks = this.requirePlaylistTracks(params.tracks);
        // 队列编辑属于独立任务：执行时使旧的电台重排/续接失效，避免稍后覆盖刚插入的曲目
        this.invalidateRadioReorders();
        const ok = await api.insertTracksAfterCurrent(tracks);
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '插入下一首播放队列失败', {
                step: 'insertNext',
                state: this.snapshot()
            });
        }
        await this.tick();
        return this.snapshot();
    }

    private async commandPlayTrack(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const rawQueueMode = params.queueMode === undefined ? 'insertNext' : params.queueMode;
        if (rawQueueMode !== 'insertNext' && rawQueueMode !== 'replace') {
            throw new AgentCommandError('INVALID_ARGUMENT', "queueMode 必须是 'insertNext' 或 'replace'", {
                queueMode: rawQueueMode
            });
        }
        const queueMode = rawQueueMode;
        const track = this.normalizePlaylistTrack(params.track, 'track');

        if (queueMode === 'replace') {
            const setOk = await playbackController.setPlaylist([track], 0);
            if (!setOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', '设置播放队列失败', {
                    step: 'setPlaylist',
                    state: this.snapshot()
                });
            }
            const loadOk = await playbackController.loadTrack(track.filePath);
            if (!loadOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', '加载曲目失败', {
                    step: 'loadTrack',
                    filePath: track.filePath,
                    state: this.snapshot()
                });
            }
            const playOk = await playbackController.play();
            if (!playOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', '开始播放失败', {
                    step: 'play',
                    state: this.snapshot()
                });
            }
            await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
            await this.tick();
            return this.snapshot();
        }

        // insertNext（默认）：已在队列中则跳到该位置播放；否则插到当前曲之后并跳到它
        const before = playbackStoreProvider.getState();
        const playlist = before.playlist ?? [];
        const existingIndex = findQueueIndexByTrack(playlist, track);
        let targetIndex: number;

        if (existingIndex >= 0) {
            targetIndex = existingIndex;
        } else {
            const insertOk = await api.insertTracksAfterCurrent([track]);
            if (!insertOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', '插入队列失败', {
                    step: 'insertNext',
                    state: this.snapshot()
                });
            }
            targetIndex = playlist.length === 0
                ? 0
                : (before.currentIndex >= 0 ? Math.min(before.currentIndex + 1, playlist.length) : 0);
        }

        const selectOk = await api.selectQueueIndexAndLoad(targetIndex, true);
        if (!selectOk) {
            throw new AgentCommandError('PLAYBACK_FAILED', '切换并播放曲目失败', {
                step: 'selectTrack',
                index: targetIndex,
                state: this.snapshot()
            });
        }
        await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
        await this.tick();
        return this.snapshot();
    }

    private async commandJumpTo(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const index = this.resolveQueueTargetIndex(params.target);
        const ok = await api.selectQueueIndexAndLoad(index, true);
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '跳转并播放曲目失败', {
                step: 'selectTrack',
                target: params.target,
                index,
                state: this.snapshot()
            });
        }
        await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
        await this.tick();
        return this.snapshot();
    }

    private async commandRemoveFromQueue(params: Record<string, unknown>): Promise<AgentPlaybackState> {
        const index = this.resolveQueueTargetIndex(params.target);
        const before = playbackStoreProvider.getState();
        const wasPlaying = before.isPlaying === true;
        const removingCurrent = before.currentIndex === index;
        const queueLengthAfter = (before.playlist?.length ?? 0) - 1;

        // 队列编辑属于独立任务：执行时使旧的电台重排/续接失效
        this.invalidateRadioReorders();
        const ok = await api.removeQueueIndex(index);
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '移除队列曲目失败', {
                step: 'removeFromQueue',
                target: params.target,
                index,
                state: this.snapshot()
            });
        }
        if (removingCurrent && wasPlaying && queueLengthAfter > 0) {
            await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
        }
        await this.tick();
        return this.snapshot();
    }

    private resolveQueueTargetIndex(target: unknown): number {
        const playlist = playbackStoreProvider.getState().playlist ?? [];
        if (typeof target === 'number') {
            if (!Number.isInteger(target) || target < 0 || target >= playlist.length) {
                throw new AgentCommandError('INVALID_ARGUMENT', `target 必须是 0..${playlist.length - 1} 之间的整数队列下标`, {
                    target,
                    queueLength: playlist.length
                });
            }
            return target;
        }
        if (typeof target === 'string') {
            const index = findQueueIndexByReference(playlist, target);
            if (index < 0) {
                throw new AgentCommandError('TRACK_NOT_FOUND', '队列中未找到指定曲目', {target});
            }
            return index;
        }
        throw new AgentCommandError('INVALID_ARGUMENT', 'target 必须是队列下标（number）或曲目引用（string）', {target});
    }

    // ---------------------------------------------------------------------
    // 写命令：playPlaylist + queueMode + operation（A1/A3/A4）
    // ---------------------------------------------------------------------

    private generateOperationId(): string {
        return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    }

    private async commandPlayPlaylist(
        params: Record<string, unknown>,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        const rawOperationId = params.operationId;
        let operationId: string;
        if (rawOperationId === undefined || rawOperationId === null || rawOperationId === '') {
            operationId = this.generateOperationId();
        } else if (typeof rawOperationId === 'string') {
            operationId = rawOperationId;
        } else {
            throw new AgentCommandError('INVALID_ARGUMENT', 'operationId 必须是非空字符串');
        }

        const rawQueueMode = params.queueMode === undefined ? 'replace' : params.queueMode;
        if (rawQueueMode !== 'replace' && rawQueueMode !== 'append' && rawQueueMode !== 'insertNext') {
            throw new AgentCommandError('INVALID_ARGUMENT', "queueMode 必须是 'replace' / 'append' / 'insertNext' 之一", {
                queueMode: rawQueueMode
            });
        }
        const queueMode: PlaylistQueueMode = rawQueueMode;

        const record: PlaylistOperationRecord = {
            operationId,
            method: 'playlist_play',
            queueMode,
            status: 'pending',
            startedAt: Date.now()
        };
        this.registerOperation(record);

        try {
            const result = await this.executePlayPlaylist(params, queueMode, operationId, record, signal);
            if (!record.state) {
                record.state = this.snapshot();
            }
            record.status = 'completed';
            record.finishedAt = Date.now();
            return result;
        } catch (error) {
            let commandError = error instanceof AgentCommandError
                ? error
                : new AgentCommandError('INTERNAL', error instanceof Error ? error.message : String(error));
            commandError = this.attachOperationId(commandError, operationId);

            if (record.status === 'pending' && record.error) {
                // 电台重排等待超时：记录保持 pending + error TIMEOUT，后台等待已启动
                throw commandError;
            }

            record.status = commandError.code === 'CANCELLED' ? 'cancelled' : 'failed';
            record.finishedAt = Date.now();
            record.state = this.snapshot();
            record.error = {
                code: commandError.code,
                message: commandError.message,
                ...(commandError.details !== undefined ? {details: commandError.details} : {})
            };
            throw commandError;
        }
    }

    private async executePlayPlaylist(
        params: Record<string, unknown>,
        queueMode: PlaylistQueueMode,
        operationId: string,
        record: PlaylistOperationRecord,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        // 本次队列/播放意图开始执行：先作废任何仍在途的旧电台重排与续接
        this.invalidateRadioReorders();
        if (queueMode === 'append' || queueMode === 'insertNext') {
            // 防御性忽略 mode/startIndex/explore/persistExplore
            const tracks = this.requirePlaylistTracks(params.tracks);
            const ok = queueMode === 'append'
                ? await api.appendToQueue(tracks)
                : await api.insertTracksAfterCurrent(tracks);
            if (!ok) {
                throw new AgentCommandError(
                    'PLAYBACK_FAILED',
                    queueMode === 'append' ? '追加播放队列失败' : '插入下一首播放队列失败',
                    {step: queueMode === 'append' ? 'appendToQueue' : 'insertNext', state: this.snapshot()}
                );
            }
            await this.tick();
            const state = this.snapshot();
            record.state = state;
            return {state, queueMode, operationId};
        }

        const tracks = this.requirePlaylistTracks(params.tracks);
        const rawStartIndex = params.startIndex === undefined ? 0 : params.startIndex;
        if (
            typeof rawStartIndex !== 'number'
            || !Number.isInteger(rawStartIndex)
            || rawStartIndex < 0
            || rawStartIndex >= tracks.length
        ) {
            throw new AgentCommandError('INVALID_ARGUMENT', `startIndex 必须是 0..${tracks.length - 1} 之间的整数`, {
                startIndex: rawStartIndex,
                queueLength: tracks.length
            });
        }
        const startIndex = rawStartIndex;
        const mode = params.mode === undefined ? 'sequence' : this.requireMode(params.mode);

        let explore: number | undefined;
        if (params.explore !== undefined) {
            if (
                typeof params.explore !== 'number'
                || !Number.isFinite(params.explore)
                || params.explore < 0
                || params.explore > 1
            ) {
                throw new AgentCommandError('INVALID_ARGUMENT', 'explore 必须是 0..1 之间的数字');
            }
            explore = params.explore;
        }
        let persistExplore = false;
        if (params.persistExplore !== undefined) {
            if (typeof params.persistExplore !== 'boolean') {
                throw new AgentCommandError('INVALID_ARGUMENT', 'persistExplore 必须是布尔值');
            }
            persistExplore = params.persistExplore;
        }

        // 1. 先切模式：电台走「先 sequence 再 radio」，避免旧电台重排/防抖干扰
        if (mode === 'radio') {
            if (explore !== undefined && persistExplore) {
                // 仅显式 persistExplore=true 才写全局设置（localStorage / 设置页滑杆）
                setRadioExplore(explore);
            }
            const sequenceOk = playbackController.setPlayMode('sequence');
            if (!sequenceOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', '准备电台播放失败：无法切换到顺序模式', {
                    step: 'setMode',
                    mode: 'sequence',
                    state: this.snapshot()
                });
            }
            // 清掉「探索度变化 500ms 后重排」与「loadTrack 后 200ms 重排」等尚未触发的定时器，
            // 本次由下面的显式 setPlayMode('radio') 触发唯一一次重排。
            api.cancelScheduledRadioReorders();
        } else {
            const modeOk = playbackController.setPlayMode(mode);
            if (!modeOk) {
                throw new AgentCommandError('PLAYBACK_FAILED', `切换播放模式失败: ${mode}`, {
                    step: 'setMode',
                    mode,
                    state: this.snapshot()
                });
            }
        }

        // 2. 队列 → 起始曲 → 播放
        const playlistOk = await playbackController.setPlaylist(tracks, startIndex);
        if (!playlistOk) {
            throw new AgentCommandError('PLAYBACK_FAILED', '设置播放队列失败', {
                step: 'setPlaylist',
                state: this.snapshot()
            });
        }
        const startTrackPath = tracks[startIndex].filePath;
        const loadOk = await playbackController.loadTrack(startTrackPath);
        if (!loadOk) {
            throw new AgentCommandError('PLAYBACK_FAILED', '加载起始曲目失败', {
                step: 'loadTrack',
                filePath: startTrackPath,
                state: this.snapshot()
            });
        }
        const playOk = await playbackController.play();
        if (!playOk) {
            throw new AgentCommandError('PLAYBACK_FAILED', '开始播放失败', {
                step: 'play',
                state: this.snapshot()
            });
        }
        await this.waitForState((state) => state.isPlaying === true, STATE_SETTLE_TIMEOUT_MS);
        await this.tick();

        if (mode !== 'radio') {
            const state = this.snapshot();
            record.state = state;
            return {state, queueMode: 'replace', operationId};
        }

        // 3. 显式进入电台模式并等待重排落定
        const effectiveExplore = explore !== undefined ? explore : getRadioExplore();
        const requestExploreOverride = explore !== undefined && !persistExplore ? explore : undefined;
        const attempt = await this.attemptRadioReorder({
            exploreOverride: requestExploreOverride,
            exploreForReport: effectiveExplore,
            signal
        });

        if (attempt.aborted) {
            throw new AgentCommandError('CANCELLED', '电台重排等待被更新的播放命令中止', {
                reason: 'superseded',
                phase: 'radio-reorder',
                operationId,
                state: attempt.state ?? this.snapshot()
            });
        }

        if (attempt.timedOut) {
            const stateAtTimeout = attempt.state ?? this.snapshot();
            const message = `相似电台重排超时（${RADIO_REORDER_TIMEOUT_MS}ms）`;
            const details = {
                phase: 'radio-reorder',
                timeoutMs: RADIO_REORDER_TIMEOUT_MS,
                explore: effectiveExplore,
                state: stateAtTimeout,
                operationId
            };
            // 记录保持 pending + error TIMEOUT，后台等待最终更新为 completed / failed
            record.status = 'pending';
            record.state = stateAtTimeout;
            record.error = {code: 'TIMEOUT', message, details};
            void this.waitForTimedOutRadioOperation(operationId, attempt.beforeRevision, effectiveExplore);
            throw new AgentCommandError('TIMEOUT', message, details);
        }

        const radio = attempt.radio ?? {
            applied: false,
            explore: effectiveExplore,
            poolCount: this.countPlayableQueuePaths(),
            chainCount: 0,
            reason: 'not-triggered'
        };
        await this.tick();
        const state = this.snapshot();
        record.state = state;
        record.radio = radio;
        const result: Record<string, unknown> = {state, queueMode: 'replace', operationId, radio};
        if (!radio.applied) {
            const warnings = [this.describeRadioWarning(radio.reason)];
            record.warnings = warnings;
            result.warnings = warnings;
        } else {
            delete record.warnings;
        }
        return result;
    }

    private async waitForTimedOutRadioOperation(
        operationId: string,
        beforeRevision: number,
        effectiveExplore: number
    ): Promise<void> {
        try {
            const wait: RadioReorderWaitResult = await api.waitForRadioReorder(
                RADIO_REORDER_BACKGROUND_TIMEOUT_MS,
                beforeRevision
            );
            const record = this.operations.get(operationId);
            if (!record || record.status !== 'pending') return;

            if (wait.cancelled) {
                record.status = 'cancelled';
                record.finishedAt = Date.now();
                record.state = this.snapshot();
                record.error = {
                    code: 'CANCELLED',
                    message: '电台后台重排已被后续播放操作取消',
                    details: {
                        reason: 'superseded',
                        phase: 'radio-reorder',
                        explore: effectiveExplore,
                        operationId
                    }
                };
                return;
            }

            if (wait.completed) {
                const radio = this.buildRadioInfo(wait.outcome, effectiveExplore);
                record.status = 'completed';
                record.finishedAt = Date.now();
                record.state = this.snapshot();
                record.radio = radio;
                if (!radio.applied) {
                    record.warnings = [this.describeRadioWarning(radio.reason)];
                } else {
                    delete record.warnings;
                }
                delete record.error;
            } else {
                record.status = 'failed';
                record.finishedAt = Date.now();
                record.state = this.snapshot();
                record.error = {
                    code: 'TIMEOUT',
                    message: `相似电台重排后台等待超时（${RADIO_REORDER_BACKGROUND_TIMEOUT_MS}ms）`,
                    details: {
                        phase: 'radio-reorder',
                        timeoutMs: RADIO_REORDER_BACKGROUND_TIMEOUT_MS,
                        explore: effectiveExplore,
                        operationId
                    }
                };
            }
        } catch (error) {
            const record = this.operations.get(operationId);
            if (!record || record.status !== 'pending') return;
            record.status = 'failed';
            record.finishedAt = Date.now();
            record.state = this.snapshot();
            record.error = {
                code: 'INTERNAL',
                message: error instanceof Error ? error.message : String(error),
                details: {operationId}
            };
        }
    }

    private attachOperationId(error: AgentCommandError, operationId: string): AgentCommandError {
        if (error.details && typeof error.details === 'object' && !Array.isArray(error.details)) {
            return new AgentCommandError(error.code, error.message, {
                ...(error.details as Record<string, unknown>),
                operationId
            });
        }
        return error;
    }

    // operation 记录管理：最多 100 条、非 pending 记录 TTL 2h；超量先清非 pending 的最旧项
    private pruneOperations(): void {
        const now = Date.now();
        for (const [id, record] of Array.from(this.operations.entries())) {
            if (record.status === 'pending') continue;
            const referenceTime = record.finishedAt ?? record.startedAt;
            if (now - referenceTime > OPERATION_TTL_MS) {
                this.operations.delete(id);
            }
        }
    }

    private registerOperation(record: PlaylistOperationRecord): void {
        this.pruneOperations();
        if (this.operations.has(record.operationId)) {
            this.operations.delete(record.operationId);
        }
        if (this.operations.size >= OPERATION_MAX) {
            for (const [id, existing] of Array.from(this.operations.entries())) {
                if (this.operations.size < OPERATION_MAX) break;
                if (existing.status !== 'pending') {
                    this.operations.delete(id);
                }
            }
            while (this.operations.size >= OPERATION_MAX) {
                const oldestId = this.operations.keys().next().value as string | undefined;
                if (oldestId === undefined) break;
                this.operations.delete(oldestId);
            }
        }
        this.operations.set(record.operationId, record);
    }

    private cloneOperation(record: PlaylistOperationRecord): PlaylistOperationRecord {
        try {
            return JSON.parse(JSON.stringify(record)) as PlaylistOperationRecord;
        } catch {
            return {...record};
        }
    }

    // ---------------------------------------------------------------------
    // 电台等待
    // ---------------------------------------------------------------------

    /**
     * 调用 setPlayMode('radio') 触发重排并等待结果（或超时）。
     * exploreOverride 为请求级探索度（one-shot），不会写全局设置；exploreForReport 用于返回/记录里的 explore 值。
     */
    private async attemptRadioReorder(options: {
        exploreOverride?: number;
        exploreForReport?: number;
        signal?: AbortSignal;
    } = {}): Promise<RadioAttempt> {
        const exploreForReport = options.exploreForReport ?? getRadioExplore();
        const signal = options.signal;
        if (signal?.aborted) {
            return {
                timedOut: false,
                aborted: true,
                beforeRevision: api.getRadioReorderRevision(),
                radio: null,
                state: this.snapshot()
            };
        }

        // A5：每次触发都开启新代次（MusicBoxAPI 不再复用旧 in-flight）；旧代次由 epoch 校验作废，
        // 因此这里不再需要先等上一轮收尾，减少快速连续命令的延迟。
        const beforeRevision = api.getRadioReorderRevision();
        const hasExploreOverride = typeof options.exploreOverride === 'number';
        if (hasExploreOverride) {
            api.setNextRadioExploreOverride(options.exploreOverride as number);
        }
        const ok = playbackController.setPlayMode('radio');
        if (!ok) {
            if (hasExploreOverride) api.setNextRadioExploreOverride(null);
            throw new AgentCommandError('PLAYBACK_FAILED', '切换到电台模式失败', {
                step: 'setMode',
                mode: 'radio',
                state: this.snapshot()
            });
        }

        const triggered = api.getRadioReorderRevision() !== beforeRevision;
        if (!triggered) {
            if (hasExploreOverride) api.setNextRadioExploreOverride(null);
            return {
                timedOut: false,
                beforeRevision,
                radio: {
                    applied: false,
                    explore: exploreForReport,
                    poolCount: this.countPlayableQueuePaths(),
                    chainCount: 0,
                    reason: 'not-triggered'
                }
            };
        }

        const wait = await api.waitForRadioReorder(RADIO_REORDER_TIMEOUT_MS, beforeRevision, signal);
        if (wait.aborted || wait.cancelled || signal?.aborted) {
            return {
                timedOut: false,
                aborted: true,
                beforeRevision,
                radio: null,
                state: this.snapshot()
            };
        }
        if (!wait.completed) {
            return {
                timedOut: true,
                beforeRevision,
                radio: null,
                state: this.snapshot()
            };
        }

        return {
            timedOut: false,
            beforeRevision,
            radio: this.buildRadioInfo(wait.outcome, exploreForReport)
        };
    }

    /** setMode 用：触发并等待重排；超时抛 TIMEOUT，被更新的播放意图中止抛 CANCELLED（无 operation） */
    private async enterRadioAndWait(signal: AbortSignal): Promise<AgentRadioInfo> {
        const attempt = await this.attemptRadioReorder({exploreForReport: getRadioExplore(), signal});
        if (attempt.aborted) {
            throw new AgentCommandError('CANCELLED', '电台重排等待被更新的播放命令中止', {
                reason: 'superseded',
                phase: 'radio-reorder',
                state: attempt.state ?? this.snapshot()
            });
        }
        if (attempt.timedOut) {
            throw new AgentCommandError('TIMEOUT', `相似电台重排超时（${RADIO_REORDER_TIMEOUT_MS}ms）`, {
                phase: 'radio-reorder',
                timeoutMs: RADIO_REORDER_TIMEOUT_MS,
                explore: getRadioExplore(),
                state: attempt.state ?? this.snapshot()
            });
        }
        return attempt.radio as AgentRadioInfo;
    }

    private buildRadioInfo(outcome: RadioReorderOutcome | null, exploreValue: number = getRadioExplore()): AgentRadioInfo {
        const explore = exploreValue;
        if (!outcome) {
            return {
                applied: false,
                explore,
                poolCount: this.countPlayableQueuePaths(),
                chainCount: 0,
                reason: 'not-triggered'
            };
        }
        const info: AgentRadioInfo = {
            applied: outcome.applied === true,
            explore,
            poolCount: outcome.poolCount,
            chainCount: outcome.applied === true ? outcome.chainCount : 0
        };
        if (!info.applied) {
            info.reason = outcome.reason;
        }
        return info;
    }

    private describeRadioWarning(reason: string | undefined): string {
        switch (reason) {
            case 'queue-too-short':
                return '电台重排未生效：播放队列不足 2 首，按当前顺序继续播放';
            case 'planner-unavailable':
                return '电台重排未生效：电台组件不可用';
            case 'missing-seed':
                return '电台重排未生效：当前曲目缺少文件路径';
            case 'empty-picks':
                return '电台重排未生效：没有可用的电台分析数据，或当前曲目未被分析；按传入顺序继续播放';
            case 'seed-mismatch':
            case 'first-mismatch':
                return '电台重排未生效：当前曲目不在电台分析快照或曲库中；按传入顺序继续播放';
            case 'empty-mapped':
                return '电台重排未生效：推荐曲目均不在当前曲库中；按传入顺序继续播放';
            case 'stale':
            case 'not-radio':
                return '电台重排未生效：等待期间切歌或切换了模式，重排结果已丢弃';
            case 'busy':
                return '电台重排进行中，本次未启动新的重排';
            case 'apply-failed':
                return '电台重排结果应用失败';
            case 'already-radio':
                return '当前已处于电台模式，未重新生成队列';
            case 'not-triggered':
                return '未触发电台重排';
            case 'failed':
                return '电台重排失败（详见应用日志）';
            default:
                return `电台重排未生效${reason ? `（${reason}）` : ''}`;
        }
    }

    // ---------------------------------------------------------------------
    // 工具
    // ---------------------------------------------------------------------

    private asObject(params: unknown): Record<string, unknown> {
        if (params === undefined || params === null) return {};
        if (typeof params !== 'object' || Array.isArray(params)) {
            throw new AgentCommandError('INVALID_ARGUMENT', '请求参数必须是对象');
        }
        return params as Record<string, unknown>;
    }

    private requireMode(value: unknown): PlayMode {
        if (!isAgentPlayMode(value)) {
            throw new AgentCommandError('INVALID_ARGUMENT', `mode 必须是 ${AGENT_PLAY_MODES.join(' / ')} 之一`, {
                mode: value,
                allowed: [...AGENT_PLAY_MODES]
            });
        }
        return value;
    }

    private requirePlaylistTracks(value: unknown): Track[] {
        if (!Array.isArray(value)) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'tracks 必须是曲目数组');
        }
        if (value.length === 0) {
            throw new AgentCommandError('QUEUE_EMPTY', '播放列表为空，无法播放', {step: 'validate'});
        }
        return value.map((item, index) => this.normalizePlaylistTrack(item, `tracks[${index}]`));
    }

    private normalizePlaylistTrack(item: unknown, label: string): Track {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new AgentCommandError('INVALID_ARGUMENT', `${label} 必须是曲目对象`);
        }
        const raw = item as Record<string, unknown>;
        const filePath = typeof raw.filePath === 'string' && raw.filePath.trim()
            ? raw.filePath
            : (typeof raw.path === 'string' && raw.path.trim() ? raw.path : '');
        if (!filePath) {
            throw new AgentCommandError('INVALID_ARGUMENT', `${label}.filePath 必须是非空字符串`);
        }
        return {
            ...raw,
            filePath,
            title: typeof raw.title === 'string' ? raw.title : '',
            artist: typeof raw.artist === 'string' ? raw.artist : '',
            album: typeof raw.album === 'string' ? raw.album : '',
            duration: typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : 0
        } as unknown as Track;
    }

    private toErrorPayload(error: unknown): AgentCommandErrorPayload {
        if (error instanceof AgentCommandError) {
            return {
                code: error.code,
                message: error.message,
                ...(error.details !== undefined ? {details: error.details} : {})
            };
        }
        console.error('❌ AgentCommandService: 未预期的命令错误:', error);
        const message = error instanceof Error ? error.message : String(error);
        return {code: 'INTERNAL', message: message || '渲染进程执行命令失败'};
    }

    private waitForState(
        predicate: (state: Readonly<PlaybackState>) => boolean,
        timeoutMs = STATE_SETTLE_TIMEOUT_MS
    ): Promise<boolean> {
        if (predicate(playbackStoreProvider.getState())) return Promise.resolve(true);

        return new Promise<boolean>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let unsubscribe: (() => void) | null = null;
            const finish = (value: boolean) => {
                if (settled) return;
                settled = true;
                if (timer !== null) clearTimeout(timer);
                if (unsubscribe) {
                    try {
                        unsubscribe();
                    } catch {
                        // 忽略取消订阅异常
                    }
                }
                resolve(value);
            };

            unsubscribe = playbackStoreProvider.getStore().subscribe((state) => {
                if (predicate(state)) finish(true);
            });
            timer = setTimeout(
                () => finish(predicate(playbackStoreProvider.getState())),
                Math.max(0, timeoutMs)
            );
        });
    }

    private tick(): Promise<void> {
        // 只让出一拍微任务，避免隐藏到托盘时 setTimeout(0) 被后台节流拖慢
        return Promise.resolve();
    }

    private delay(ms: number): Promise<void> {
        return new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
    }
}

export const agentCommandService = new AgentCommandService();
