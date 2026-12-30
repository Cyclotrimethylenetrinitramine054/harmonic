/**
 * Agent API 控制器：组装 ToolRegistry / AgentLibraryService / AgentBridge / AgentApiServer，
 * 提供设置页 IPC（读取/更新/轮换双令牌/最近审计）并管理服务生命周期与发现文件。
 */

import {randomUUID} from 'crypto';
import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import type {WindowManager} from '../core/WindowManager';
import type {LibraryCacheManager} from '../services/library/LibraryCacheManager';
import type {SimilarityService} from '../services/radio/SimilarityService';
import type {LibraryController} from '../controllers/LibraryController';
import type {SettingsController} from '../controllers/SettingsController';
import type {AnalysisController} from '../controllers/AnalysisController';
import {LOOPBACK_HOST} from './AgentAuth';
import {AgentApiServer} from './AgentApiServer';
import {AgentAuditLogger} from './AgentAuditLogger';
import {AgentBridge} from './AgentBridge';
import {AgentDiscovery} from './AgentDiscovery';
import {AgentJobService} from './AgentJobService';
import {AgentLibraryService} from './AgentLibraryService';
import {normalizeTrackAssets} from './libraryTrackAssets';
import {
    AGENT_API_DEFAULT_PORT,
    AGENT_TOKEN_SCOPES,
    AgentSettingsStore,
    parseAgentTokenGraceSeconds
} from './AgentSettingsStore';
import {ToolError, ToolRegistry, type ToolCallBeforeInfo} from './ToolRegistry';
import {isContentId, normalizeContentId} from '../services/library/contentId';
import type {
    AgentApiSettingsRecord,
    AgentApiSettingsView,
    AgentAuditEntry,
    AgentTokenGraceStatus,
    AgentTokenScope,
    AgentBridgeRequestOptions,
    LibraryStats,
    PlaylistPlayInput
} from './contracts';

const PLAY_MODES = ['sequence', 'shuffle', 'repeat-one', 'radio'] as const;
type PlayMode = typeof PLAY_MODES[number];
type QueueMode = 'replace' | 'append' | 'insertNext';

/** 播放类写工具：执行前尽量记录当前播放摘要（审计 before） */
const PLAYBACK_WRITE_TOOLS: ReadonlySet<string> = new Set([
    'playlist_play',
    'playback_play',
    'playback_pause',
    'playback_toggle',
    'playback_next',
    'playback_previous',
    'playback_seek',
    'playback_set_volume',
    'playback_set_mode',
    'playback_play_track',
    'playback_insert_next',
    'playback_jump_to',
    'playback_remove_from_queue'
]);

/** 曲库添加类写工具：执行前记录曲库总数 */
const LIBRARY_WRITE_TOOLS: ReadonlySet<string> = new Set([
    'library_add_tracks',
    'library_add_folder'
]);

const AUDIT_DEFAULT_LIMIT = 20;
const AUDIT_MAX_LIMIT = 100;
const BEFORE_STATE_TIMEOUT_MS = 800;
const BRIDGE_READY_TIMEOUT_MS = 3000;
const PLAYLIST_PLAY_TIMEOUT_MS = 25000;
/** playback_wait_for_change 默认/最大等待（与渲染端 playbackRevision.ts 保持一致） */
const WAIT_FOR_CHANGE_DEFAULT_TIMEOUT_MS = 10000;
const WAIT_FOR_CHANGE_MAX_TIMEOUT_MS = 25000;
/** 等待类桥请求的额外超时余量：确保主进程比渲染端晚超时，能收到结构化结果/错误 */
const WAIT_BRIDGE_TIMEOUT_MARGIN_MS = 5000;
/** library_get_track 的封面/歌词查找在渲染端可能触发网络源，给比默认 15s 更宽的等待上限 */
const TRACK_ASSETS_TIMEOUT_MS = 20000;

export interface AgentApiControllerOptions {
    userDataDir: string;
    appVersion: string;
    windowManager: WindowManager;
    libraryCacheManager: LibraryCacheManager;
    similarity: SimilarityService;
    libraryController: LibraryController;
    settingsController: SettingsController;
    analysisController: AnalysisController;
    /** 时钟注入（测试用；默认系统时间，传递给配置存储与鉴权） */
    now?: () => Date;
}

function normalizePath(value: string): string {
    return value.replace(/\//g, '\\').toLowerCase();
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 审计 before 摘要：只保留 {isPlaying, current, currentIndex, queueLength, mode} */
function summarizePlaybackForAudit(raw: unknown): Record<string, unknown> | undefined {
    if (!isRecord(raw)) return undefined;
    const currentRaw = isRecord(raw.current) ? raw.current : null;
    let current: string | null = null;
    if (currentRaw) {
        const title = typeof currentRaw.title === 'string' ? currentRaw.title.trim() : '';
        const artist = typeof currentRaw.artist === 'string' ? currentRaw.artist.trim() : '';
        if (title || artist) {
            current = [title, artist].filter(Boolean).join(' - ');
        }
    }
    return {
        isPlaying: raw.isPlaying === true,
        current,
        currentIndex: typeof raw.currentIndex === 'number' ? raw.currentIndex : -1,
        queueLength: typeof raw.queueLength === 'number' ? raw.queueLength : 0,
        mode: typeof raw.mode === 'string' ? raw.mode : null
    };
}

@Controller('agentApi')
export class AgentApiController extends BaseController {
    private readonly store: AgentSettingsStore;
    private readonly discovery: AgentDiscovery;
    private readonly auditLogger: AgentAuditLogger;
    private readonly jobService: AgentJobService;
    private readonly registry: ToolRegistry;
    private readonly libraryService: AgentLibraryService;
    private readonly bridge: AgentBridge;
    private readonly appVersion: string;
    private readonly now: () => Date;
    private server: AgentApiServer | null = null;
    private settings: AgentApiSettingsRecord | null = null;
    private lastError: string | null = null;
    private started = false;
    private stopped = false;
    private bridgeUnregistered = false;
    private opChain: Promise<void> = Promise.resolve();

    constructor(options: AgentApiControllerOptions) {
        super();
        this.appVersion = options.appVersion;
        this.now = options.now ?? (() => new Date());
        this.store = new AgentSettingsStore(options.userDataDir, {now: this.now});
        this.discovery = new AgentDiscovery(options.userDataDir);
        this.auditLogger = new AgentAuditLogger(options.userDataDir);
        this.registry = new ToolRegistry({
            observer: (event) => this.auditLogger.recordCall(event),
            beforeCall: (info) => this.beforeToolCall(info)
        });
        this.jobService = new AgentJobService();
        this.libraryService = new AgentLibraryService({
            libraryCacheManager: options.libraryCacheManager,
            similarity: options.similarity,
            libraryController: options.libraryController,
            settingsController: options.settingsController,
            analysisController: options.analysisController,
            userDataDir: options.userDataDir,
            jobService: this.jobService
        });
        this.bridge = new AgentBridge(options.windowManager);
        this.registerOwnTools();
        try {
            this.libraryService.registerTools(this.registry);
        } catch (error) {
            console.warn('⚠️ Agent 曲库工具注册失败（并行模块尚未就绪？）:', describeError(error));
        }
    }

    override register(): void {
        super.register();
        try {
            this.bridge.register();
            this.bridgeUnregistered = false;
        } catch (error) {
            console.warn('⚠️ Agent 桥注册失败（并行模块尚未就绪？）:', describeError(error));
        }
    }

    override unregister(): void {
        this.cleanupRuntime();
        super.unregister();
    }

    /** 启动监听：读取配置，enabled 时按配置端口 listen；EADDRINUSE 时回退系统分配端口。失败记入 lastError 不抛出 */
    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;
        this.stopped = false;
        await this.enqueue(async () => {
            if (this.stopped) return;
            try {
                this.settings = this.store.load();
            } catch (error) {
                this.recordError(`读取 Agent API 配置失败: ${describeError(error)}`);
                return;
            }
            if (!this.settings.enabled) return;
            await this.launchServer(this.settings);
        });
    }

    /** 停止监听、删除本进程写入的发现文件并注销桥（同步完成清理；可重复调用） */
    async stop(): Promise<void> {
        this.stopped = true;
        this.cleanupRuntime();
    }

    @IpcHandle('agentApi:getSettings')
    async getSettings(): Promise<AgentApiSettingsView> {
        if (!this.settings) {
            try {
                this.settings = this.store.load();
            } catch (error) {
                return {...this.buildView(), error: `读取 Agent API 配置失败: ${describeError(error)}`};
            }
        }
        return this.buildView();
    }

    @IpcHandle('agentApi:updateSettings')
    async updateSettings(patch: unknown): Promise<AgentApiSettingsView> {
        if (!isRecord(patch)) {
            return {...this.buildView(), error: 'Invalid settings payload'};
        }
        const nextPatch: {enabled?: boolean; port?: number} = {};
        if (patch.enabled !== undefined) {
            if (typeof patch.enabled !== 'boolean') {
                return {...this.buildView(), error: 'enabled must be a boolean'};
            }
            nextPatch.enabled = patch.enabled;
        }
        if (patch.port !== undefined) {
            if (typeof patch.port !== 'number') {
                return {...this.buildView(), error: 'port must be an integer between 1024 and 65535'};
            }
            nextPatch.port = patch.port;
        }

        return this.enqueue(async () => {
            const previous = this.settings;
            let updated: AgentApiSettingsRecord;
            try {
                updated = this.store.update(nextPatch);
            } catch (error) {
                return {...this.buildView(), error: describeError(error)};
            }
            this.settings = updated;
            const changed = !previous || previous.enabled !== updated.enabled || previous.port !== updated.port;
            if (!changed || this.stopped) {
                return this.buildView();
            }
            if (!updated.enabled) {
                this.closeServerAndDiscovery();
                this.lastError = null;
                return this.buildView();
            }
            await this.launchServer(updated);
            return this.buildView();
        });
    }

    /**
     * 轮换令牌（IPC）。
     * 兼容旧调用：`rotateToken('control')` / `rotateToken({scope:'admin'})` 默认立即失效；
     * 新调用可带宽限期：`rotateToken({scope:'control', graceSeconds:300})` 或 `rotateToken('control', {graceSeconds:300})`。
     */
    @IpcHandle('agentApi:rotateToken')
    async rotateToken(scope: unknown, options?: unknown): Promise<AgentApiSettingsView> {
        const argRecord = isRecord(scope) ? scope : null;
        const target = argRecord && 'scope' in argRecord ? argRecord.scope : scope;
        if (target !== 'control' && target !== 'admin') {
            return {...this.buildView(), error: 'Token scope must be control or admin'};
        }
        const targetScope: AgentTokenScope = target;
        let graceSeconds: number;
        try {
            const graceInput = argRecord && argRecord.graceSeconds !== undefined ? argRecord.graceSeconds : options;
            graceSeconds = parseAgentTokenGraceSeconds(graceInput);
        } catch (error) {
            return {...this.buildView(), error: describeError(error)};
        }
        return this.enqueue(async () => {
            let rotated: AgentApiSettingsRecord;
            try {
                rotated = this.store.rotateToken(targetScope, {graceSeconds});
            } catch (error) {
                return {...this.buildView(), error: describeError(error)};
            }
            this.settings = rotated;
            if (this.server) {
                this.server.setTokens(rotated.tokens, rotated.grace);
            }
            return this.buildView();
        });
    }

    @IpcHandle('agentApi:getAudit')
    async getAudit(limit?: unknown): Promise<AgentAuditEntry[]> {
        const count = typeof limit === 'number' && Number.isInteger(limit)
            ? Math.max(1, Math.min(AUDIT_MAX_LIMIT, limit))
            : AUDIT_DEFAULT_LIMIT;
        try {
            return this.auditLogger.readRecent(count);
        } catch (error) {
            console.warn('⚠️ 读取 Agent 审计日志失败:', describeError(error));
            return [];
        }
    }

    /** 写操作执行前的审计摘要；失败/未就绪一律返回 undefined，不阻塞工具调用 */
    private async beforeToolCall(info: ToolCallBeforeInfo): Promise<unknown> {
        try {
            if (PLAYBACK_WRITE_TOOLS.has(info.tool)) {
                if (!this.bridge.isReady()) return undefined;
                const raw = await this.bridge.request<unknown>(
                    'playback.getState',
                    {upcomingLimit: 0},
                    {timeoutMs: BEFORE_STATE_TIMEOUT_MS}
                );
                return summarizePlaybackForAudit(raw);
            }
            if (LIBRARY_WRITE_TOOLS.has(info.tool)) {
                try {
                    return {totalTracks: this.libraryService.getStats().totalTracks};
                } catch {
                    return undefined;
                }
            }
        } catch {
            // 取摘要失败不影响写操作本身
        }
        return undefined;
    }

    private registerOwnTools(): void {
        this.registry.register('system_info', () => this.toolSystemInfo());
        this.registry.register('playlist_play', (args) => this.toolPlaylistPlay(args));
        this.registry.register('playback_get_state', (args) => this.callBridge('playback.getState', args));
        this.registry.register('playback_play', () => this.callBridge('playback.play', {}));
        this.registry.register('playback_pause', () => this.callBridge('playback.pause', {}));
        this.registry.register('playback_toggle', () => this.callBridge('playback.toggle', {}));
        this.registry.register('playback_next', () => this.callBridge('playback.next', {}));
        this.registry.register('playback_previous', () => this.callBridge('playback.previous', {}));
        this.registry.register('playback_seek', (args) => this.callBridge('playback.seek', {position: args.position}));
        this.registry.register('playback_set_volume', (args) => this.callBridge('playback.setVolume', {volume: args.volume}));
        this.registry.register('playback_set_mode', (args) => this.callBridge('playback.setMode', {mode: args.mode}));
        this.registry.register('playback_play_track', (args) => this.toolPlayTrack(args));
        this.registry.register('playback_insert_next', (args) => this.toolInsertNext(args));
        this.registry.register('playback_jump_to', (args) => this.toolQueueTarget(args, 'playback.jumpTo'));
        this.registry.register('playback_remove_from_queue', (args) => this.toolQueueTarget(args, 'playback.removeFromQueue'));
        this.registry.register('playback_get_operation', (args) => this.callBridge('playback.getOperation', {operationId: args.operationId}));
        this.registry.register('playback_cancel_pending', () => this.callBridge('playback.cancelPending', {}));
        this.registry.register('playback_wait_for_change', (args) => this.toolWaitForChange(args));
        this.registry.register('library_get_favorites', (args) => this.toolGetFavorites(args));
        this.registry.register('library_get_recent', (args) => this.toolGetRecent(args));
        this.registry.register('library_set_favorite', (args) => this.toolSetFavorite(args));
        this.registry.register('library_get_track', (args) => this.toolGetTrack(args));
    }

    /**
     * jump/remove 的 target：下标原样传；曲目引用中 contentId 先由主进程解析为曲库当前曲目的 filePath
     * 再交给渲染端按队列匹配（队列项可能没有 contentId）；fileId/filePath 原样传递，保持既有队列匹配语义。
     * 曲库解析失败时保留原 target，由渲染端按既有规则返回 TRACK_NOT_FOUND。
     */
    private async toolQueueTarget(
        args: Record<string, unknown>,
        method: 'playback.jumpTo' | 'playback.removeFromQueue'
    ): Promise<unknown> {
        let target = args.target;
        if (typeof target === 'string' && isContentId(target)) {
            try {
                const resolved = await this.libraryService.resolveTrackReference(target);
                if (resolved && typeof resolved.filePath === 'string' && resolved.filePath) {
                    target = resolved.filePath;
                }
            } catch {
                // 曲库暂不可用：保留 contentId 原样传递
            }
        }
        return this.callBridge(method, {target});
    }

    private async callBridge(
        method: string,
        params: Record<string, unknown>,
        options?: AgentBridgeRequestOptions
    ): Promise<unknown> {
        if (!this.bridge.isReady()) {
            await this.bridge.waitReady(BRIDGE_READY_TIMEOUT_MS);
        }
        return this.bridge.request(method, params, options);
    }

    private toolSystemInfo(): Record<string, unknown> {
        const running = this.isServerRunning();
        const port = running ? this.server?.actualPort ?? null : null;
        const baseUrl = port !== null ? `http://${LOOPBACK_HOST}:${port}` : null;
        let stats: LibraryStats | null = null;
        let statsError: string | undefined;
        try {
            stats = this.libraryService.getStats();
        } catch (error) {
            statsError = describeError(error);
        }
        return {
            name: 'harmonic',
            version: this.appVersion,
            running,
            port,
            mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
            restBase: baseUrl ? `${baseUrl}/api/v1` : null,
            stats,
            ...(statsError ? {statsError} : {})
        };
    }

    private async toolPlayTrack(args: Record<string, unknown>): Promise<unknown> {
        const trackRef = args.track;
        if (typeof trackRef !== 'string' || trackRef.length === 0) {
            throw new ToolError('INVALID_ARGUMENT', 'track must be a non-empty track reference');
        }
        const queueModeValue = args.queueMode === undefined ? 'insertNext' : args.queueMode;
        if (queueModeValue !== 'insertNext' && queueModeValue !== 'replace') {
            throw new ToolError('INVALID_ARGUMENT', 'queueMode must be one of: insertNext, replace');
        }
        const resolved = await this.libraryService.resolvePlaylistForPlay({tracks: [trackRef]});
        const track = resolved && Array.isArray(resolved.tracks) ? resolved.tracks[0] : undefined;
        if (!track) {
            throw new ToolError('TRACK_NOT_FOUND', 'Track was not found', {unresolved: [trackRef]});
        }
        return this.callBridge('playback.playTrack', {track, queueMode: queueModeValue});
    }

    private async toolInsertNext(args: Record<string, unknown>): Promise<unknown> {
        const hasTrack = args.track !== undefined;
        const hasTracks = args.tracks !== undefined;
        if (hasTrack === hasTracks) {
            throw new ToolError('INVALID_ARGUMENT', 'Exactly one of track or tracks must be provided');
        }
        let refs: string[];
        if (hasTrack) {
            if (typeof args.track !== 'string' || args.track.length === 0) {
                throw new ToolError('INVALID_ARGUMENT', 'track must be a non-empty track reference');
            }
            refs = [args.track];
        } else {
            const tracks = args.tracks;
            if (!Array.isArray(tracks) || tracks.length === 0 ||
                tracks.some(track => typeof track !== 'string' || track.length === 0)) {
                throw new ToolError('INVALID_ARGUMENT', 'tracks must be a non-empty array of non-empty track references');
            }
            refs = tracks as string[];
        }
        const resolved = await this.libraryService.resolvePlaylistForPlay({tracks: refs});
        if (!resolved || !Array.isArray(resolved.tracks) || resolved.tracks.length === 0) {
            throw new ToolError('TRACK_NOT_FOUND', 'No tracks were resolved', {unresolved: refs});
        }
        return this.callBridge('playback.insertNext', {tracks: resolved.tracks});
    }

    /** A6：渲染端长轮询 revision 变化；桥超时始终比 wait 的 timeoutMs 多 5s */
    private toolWaitForChange(args: Record<string, unknown>): Promise<unknown> {
        const sinceRevision = args.sinceRevision;
        if (typeof sinceRevision !== 'number' || !Number.isInteger(sinceRevision) || sinceRevision < 0) {
            throw new ToolError('INVALID_ARGUMENT', 'sinceRevision must be an integer >= 0', {parameter: 'sinceRevision'});
        }
        let timeoutMs = WAIT_FOR_CHANGE_DEFAULT_TIMEOUT_MS;
        if (args.timeoutMs !== undefined) {
            if (
                typeof args.timeoutMs !== 'number'
                || !Number.isInteger(args.timeoutMs)
                || args.timeoutMs < 0
                || args.timeoutMs > WAIT_FOR_CHANGE_MAX_TIMEOUT_MS
            ) {
                throw new ToolError(
                    'INVALID_ARGUMENT',
                    `timeoutMs must be an integer between 0 and ${WAIT_FOR_CHANGE_MAX_TIMEOUT_MS}`,
                    {parameter: 'timeoutMs'}
                );
            }
            timeoutMs = args.timeoutMs;
        }
        return this.callBridge(
            'playback.waitForChange',
            {sinceRevision, timeoutMs},
            {timeoutMs: timeoutMs + WAIT_BRIDGE_TIMEOUT_MARGIN_MS}
        );
    }

    // ── B1：收藏 / 最近播放（数据源在渲染端 localStorage，经桥读写）───────

    private async toolGetFavorites(args: Record<string, unknown>): Promise<unknown> {
        const raw = await this.callBridge('library.getFavorites', {});
        const paths = Array.isArray(raw)
            ? raw
            : (isRecord(raw) && Array.isArray(raw.paths) ? raw.paths : null);
        if (!paths) {
            throw new ToolError('INTERNAL', '渲染端返回的收藏列表格式无效');
        }
        return this.libraryService.getFavorites(args, paths);
    }

    private async toolGetRecent(args: Record<string, unknown>): Promise<unknown> {
        const raw = await this.callBridge('library.getRecent', {});
        const items = Array.isArray(raw)
            ? raw
            : (isRecord(raw) && Array.isArray(raw.items) ? raw.items : null);
        if (!items) {
            throw new ToolError('INTERNAL', '渲染端返回的播放历史格式无效');
        }
        return this.libraryService.getRecent(args, items);
    }

    private async toolSetFavorite(args: Record<string, unknown>): Promise<unknown> {
        const trackRef = args.track;
        if (typeof trackRef !== 'string' || trackRef.trim().length === 0) {
            throw new ToolError('INVALID_ARGUMENT', 'track 必须是非空曲目引用');
        }
        if (typeof args.favorite !== 'boolean') {
            throw new ToolError('INVALID_ARGUMENT', 'favorite 必须是布尔值');
        }
        const track = await this.libraryService.resolveTrackSummary(trackRef);
        const raw = await this.callBridge('library.setFavorite', {
            filePath: track.filePath,
            favorite: args.favorite
        });
        if (!isRecord(raw) || typeof raw.favorite !== 'boolean' || typeof raw.count !== 'number' || !Number.isFinite(raw.count)) {
            throw new ToolError('INTERNAL', '渲染端返回的收藏状态格式无效');
        }
        return {favorite: raw.favorite, count: raw.count, track};
    }

    // ── B2：单曲详情（主进程元数据/标签 + 渲染端封面/歌词）───────────────

    private async toolGetTrack(args: Record<string, unknown>): Promise<unknown> {
        const base = await this.libraryService.getTrackBase(args);
        const track = base.track;
        const rawAssets = await this.callBridge(
            'library.getTrackAssets',
            {
                track: {
                    fileId: track.fileId,
                    filePath: track.filePath,
                    title: track.title,
                    artist: track.artist,
                    album: track.album,
                    duration: track.duration
                }
            },
            {timeoutMs: TRACK_ASSETS_TIMEOUT_MS}
        );
        const {cover, lyrics} = normalizeTrackAssets(rawAssets);
        return {...base, cover, lyrics};
    }

    private async toolPlaylistPlay(args: Record<string, unknown>): Promise<unknown> {
        const queueModeValue = args.queueMode === undefined ? 'replace' : args.queueMode;
        if (queueModeValue !== 'replace' && queueModeValue !== 'append' && queueModeValue !== 'insertNext') {
            throw new ToolError('INVALID_ARGUMENT', 'queueMode must be one of: replace, append, insertNext');
        }
        const queueMode: QueueMode = queueModeValue;

        if (queueMode !== 'replace') {
            for (const key of ['mode', 'start', 'explore', 'persistExplore'] as const) {
                if (args[key] !== undefined) {
                    throw new ToolError(
                        'INVALID_ARGUMENT',
                        `${key} is only allowed when queueMode is "replace"`,
                        {parameter: key, queueMode}
                    );
                }
            }
        }

        const hasPlaylist = args.playlist !== undefined;
        const hasTracks = args.tracks !== undefined;
        if (hasPlaylist === hasTracks) {
            throw new ToolError('INVALID_ARGUMENT', 'Exactly one of playlist or tracks must be provided');
        }

        const input: PlaylistPlayInput = {};
        if (hasPlaylist) {
            const playlist = args.playlist;
            if (typeof playlist === 'string') {
                const trimmed = playlist.trim();
                if (!trimmed) {
                    throw new ToolError('INVALID_ARGUMENT', 'playlist must not be empty');
                }
                input.playlist = trimmed;
            } else if (isRecord(playlist)) {
                const id = typeof playlist.id === 'string' && playlist.id.length > 0 ? playlist.id : null;
                const name = typeof playlist.name === 'string' && playlist.name.length > 0 ? playlist.name : null;
                if ((id === null) === (name === null)) {
                    throw new ToolError('INVALID_ARGUMENT', 'playlist object requires exactly one of id or name');
                }
                input.playlist = id !== null ? {id} : {name: name as string};
            } else {
                throw new ToolError('INVALID_ARGUMENT', 'playlist must be a string or an object {id?|name?}');
            }
        } else {
            const tracks = args.tracks;
            if (!Array.isArray(tracks) || tracks.length === 0 ||
                tracks.some(track => typeof track !== 'string' || track.length === 0)) {
                throw new ToolError('INVALID_ARGUMENT', 'tracks must be a non-empty array of non-empty track references');
            }
            input.tracks = tracks as string[];
        }

        const operationId = randomUUID();

        if (queueMode !== 'replace') {
            const resolved = await this.libraryService.resolvePlaylistForPlay(input);
            if (!resolved || !Array.isArray(resolved.tracks) || resolved.tracks.length === 0) {
                throw new ToolError('QUEUE_EMPTY', 'No playable tracks were resolved', {
                    missingTrackIds: resolved?.missingTrackIds ?? []
                });
            }
            const params: Record<string, unknown> = {tracks: resolved.tracks, queueMode, operationId};
            let result: unknown;
            try {
                result = await this.callBridge('playback.playPlaylist', params, {timeoutMs: PLAYLIST_PLAY_TIMEOUT_MS});
            } catch (error) {
                throw this.attachOperationIdToError(error, operationId);
            }
            return this.finalizePlaylistPlayResult(
                result,
                queueMode,
                operationId,
                hasPlaylist ? resolved.missingTrackIds : undefined
            );
        }

        const modeValue = args.mode === undefined ? 'sequence' : args.mode;
        if (typeof modeValue !== 'string' || !(PLAY_MODES as readonly string[]).includes(modeValue)) {
            throw new ToolError('INVALID_ARGUMENT', `mode must be one of: ${PLAY_MODES.join(', ')}`);
        }
        const mode = modeValue as PlayMode;

        if (args.explore !== undefined) {
            if (typeof args.explore !== 'number' || !Number.isFinite(args.explore) || args.explore < 0 || args.explore > 1) {
                throw new ToolError('INVALID_ARGUMENT', 'explore must be a number between 0 and 1');
            }
        }
        if (args.persistExplore !== undefined && typeof args.persistExplore !== 'boolean') {
            throw new ToolError('INVALID_ARGUMENT', 'persistExplore must be a boolean');
        }

        const resolved = await this.libraryService.resolvePlaylistForPlay(input);
        if (!resolved || !Array.isArray(resolved.tracks) || resolved.tracks.length === 0) {
            throw new ToolError('QUEUE_EMPTY', 'No playable tracks were resolved', {
                missingTrackIds: resolved?.missingTrackIds ?? []
            });
        }
        const tracks = resolved.tracks;

        let startIndex = 0;
        if (args.start !== undefined) {
            if (typeof args.start === 'number') {
                if (!Number.isInteger(args.start)) {
                    throw new ToolError('INVALID_ARGUMENT', 'start index must be an integer');
                }
                if (args.start < 0 || args.start >= tracks.length) {
                    throw new ToolError('INVALID_ARGUMENT', `start index ${args.start} is out of range (queue length ${tracks.length})`);
                }
                startIndex = args.start;
            } else if (typeof args.start === 'string') {
                const reference = args.start;
                if (reference.length === 0) {
                    throw new ToolError('INVALID_ARGUMENT', 'start reference must not be empty');
                }
                const byId = tracks.findIndex(track => typeof track.fileId === 'string' && track.fileId === reference);
                if (byId >= 0) {
                    startIndex = byId;
                } else {
                    const normalized = normalizePath(reference);
                    let matchedIndex = tracks.findIndex(track =>
                        typeof track.filePath === 'string' && normalizePath(track.filePath) === normalized);
                    const contentRef = normalizeContentId(reference);
                    if (matchedIndex < 0 && contentRef) {
                        matchedIndex = tracks.findIndex(track =>
                            normalizeContentId(track.contentId) === contentRef);
                        if (matchedIndex < 0) {
                            // contentId 可能尚未附着在解析后的队列条目上：回曲库解析成 fileId/filePath 再匹配
                            const resolved = await this.libraryService.resolveTrackReference(reference);
                            if (resolved) {
                                const resolvedFileId = String(resolved.fileId ?? '');
                                const resolvedPath = normalizePath(String(resolved.filePath ?? ''));
                                matchedIndex = tracks.findIndex(track =>
                                    (!!resolvedFileId && track.fileId === resolvedFileId)
                                    || normalizePath(String(track.filePath ?? '')) === resolvedPath
                                    || normalizeContentId(track.contentId) === contentRef);
                            }
                        }
                    }
                    if (matchedIndex < 0) {
                        throw new ToolError('TRACK_NOT_FOUND', 'Start track was not found in the resolved queue', {
                            unresolved: [reference]
                        });
                    }
                    startIndex = matchedIndex;
                }
            } else {
                throw new ToolError('INVALID_ARGUMENT', 'start must be an index number or a track reference string');
            }
        }

        const params: Record<string, unknown> = {tracks, startIndex, mode, queueMode: 'replace', operationId};
        if (args.explore !== undefined) {
            params.explore = args.explore;
        }
        if (args.persistExplore !== undefined) {
            params.persistExplore = args.persistExplore;
        }

        let result: unknown;
        try {
            result = await this.callBridge('playback.playPlaylist', params, {timeoutMs: PLAYLIST_PLAY_TIMEOUT_MS});
        } catch (error) {
            throw this.attachOperationIdToError(error, operationId);
        }
        return this.finalizePlaylistPlayResult(
            result,
            'replace',
            operationId,
            hasPlaylist ? resolved.missingTrackIds : undefined
        );
    }

    /** 把 operationId 合并进 ToolError.details（保留 TIMEOUT 等错误里携带的 state 等字段） */
    private attachOperationIdToError(error: unknown, operationId: string): unknown {
        if (!(error instanceof ToolError)) {
            return error;
        }
        const details = isRecord(error.details)
            ? {...error.details, operationId}
            : {operationId, details: error.details};
        return new ToolError(error.code, error.message, details, error.httpStatus);
    }

    private finalizePlaylistPlayResult(
        result: unknown,
        queueMode: QueueMode,
        operationId: string,
        missingTrackIds?: string[]
    ): unknown {
        let output: unknown = result;
        if (queueMode === 'replace') {
            output = isRecord(result)
                ? {...result, operationId, queueMode: 'replace'}
                : {result, operationId, queueMode: 'replace'};
        } else if (isRecord(result) && result.operationId === undefined) {
            output = {...result, operationId};
        }
        if (missingTrackIds && missingTrackIds.length > 0 && isRecord(output)) {
            output = {...output, missingTrackIds};
        }
        return output;
    }

    private async launchServer(settings: AgentApiSettingsRecord): Promise<void> {
        this.closeServerAndDiscovery();
        const server = new AgentApiServer({
            registry: this.registry,
            tokens: settings.tokens,
            grace: settings.grace,
            now: this.now,
            appVersion: this.appVersion
        });

        let actualPort: number;
        try {
            actualPort = await server.listen(settings.port);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
                server.close();
                this.recordError(`Agent API 启动失败: ${describeError(error)}`);
                return;
            }
            console.warn(`⚠️ Agent API 端口 ${settings.port} 已被占用，回退到系统分配端口`);
            try {
                actualPort = await server.listen(0);
            } catch (fallbackError) {
                server.close();
                this.recordError(`Agent API 启动失败: ${describeError(fallbackError)}`);
                return;
            }
        }

        if (this.stopped) {
            server.close();
            return;
        }
        this.server = server;
        this.lastError = null;
        try {
            this.discovery.write(actualPort, new Date());
        } catch (error) {
            console.warn('⚠️ 写入 Agent API 发现文件失败:', describeError(error));
        }
    }

    private closeServerAndDiscovery(): void {
        const server = this.server;
        this.server = null;
        if (server) {
            try {
                server.close();
            } catch (error) {
                console.warn('⚠️ 关闭 Agent API 服务失败:', describeError(error));
            }
        }
        try {
            this.discovery.removeIfOwned();
        } catch (error) {
            console.warn('⚠️ 清理 Agent API 发现文件失败:', describeError(error));
        }
    }

    private cleanupRuntime(): void {
        this.closeServerAndDiscovery();
        if (!this.bridgeUnregistered) {
            this.bridgeUnregistered = true;
            try {
                this.bridge.unregister();
            } catch (error) {
                console.warn('⚠️ 注销 Agent 桥失败:', describeError(error));
            }
        }
    }

    private recordError(message: string): void {
        this.lastError = message;
        console.error('❌', message);
    }

    private isServerRunning(): boolean {
        return this.server?.isRunning === true;
    }

    private buildView(): AgentApiSettingsView {
        const settings = this.settings;
        const running = this.isServerRunning();
        const actualPort = running ? this.server?.actualPort ?? null : null;
        const baseUrl = actualPort !== null ? `http://${LOOPBACK_HOST}:${actualPort}` : null;
        const tokens = settings?.tokens;
        const tokenGrace = this.collectTokenGrace(settings);
        const view: AgentApiSettingsView = {
            enabled: settings?.enabled ?? false,
            port: settings?.port ?? AGENT_API_DEFAULT_PORT,
            running,
            actualPort,
            mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
            restBase: baseUrl ? `${baseUrl}/api/v1` : null,
            controlToken: tokens?.control ?? '',
            adminToken: tokens?.admin ?? '',
            tokenGrace,
            auditFile: this.auditLogger.filePath
        };
        if (this.lastError) {
            view.error = this.lastError;
        }
        return view;
    }

    /** 当前仍处于宽限期的旧令牌状态（仅 scope/时间，绝不含旧令牌本身） */
    private collectTokenGrace(settings: AgentApiSettingsRecord | null): AgentTokenGraceStatus[] {
        if (!settings?.grace) return [];
        const nowMs = this.now().getTime();
        const statuses: AgentTokenGraceStatus[] = [];
        for (const scope of AGENT_TOKEN_SCOPES) {
            const entry = settings.grace[scope];
            if (!entry) continue;
            const expiresAtMs = Date.parse(entry.expiresAt);
            if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) continue;
            statuses.push({
                scope,
                rotatedAt: entry.rotatedAt,
                expiresAt: entry.expiresAt,
                remainingSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000))
            });
        }
        return statuses;
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = this.opChain.then(task, task);
        this.opChain = run.then(() => undefined, () => undefined);
        return run;
    }
}
