/**
 * Agent API 控制器：组装 ToolRegistry / AgentLibraryService / AgentBridge / AgentApiServer，
 * 提供设置页 IPC（读取/更新/轮换令牌）并管理服务生命周期与发现文件。
 */

import {BaseController, Controller, IpcHandle} from '../decorators/IpcHandler';
import type {WindowManager} from '../core/WindowManager';
import type {LibraryCacheManager} from '../services/library/LibraryCacheManager';
import type {SimilarityService} from '../services/radio/SimilarityService';
import type {LibraryController} from '../controllers/LibraryController';
import type {SettingsController} from '../controllers/SettingsController';
import type {AnalysisController} from '../controllers/AnalysisController';
import {LOOPBACK_HOST} from './AgentAuth';
import {AgentApiServer} from './AgentApiServer';
import {AgentBridge} from './AgentBridge';
import {AgentDiscovery} from './AgentDiscovery';
import {AgentLibraryService} from './AgentLibraryService';
import {AGENT_API_DEFAULT_PORT, AgentSettingsStore} from './AgentSettingsStore';
import {ToolError, ToolRegistry} from './ToolRegistry';
import type {
    AgentApiSettingsRecord,
    AgentApiSettingsView,
    LibraryStats,
    PlaylistPlayInput
} from './contracts';

const PLAY_MODES = ['sequence', 'shuffle', 'repeat-one', 'radio'] as const;
type PlayMode = typeof PLAY_MODES[number];

export interface AgentApiControllerOptions {
    userDataDir: string;
    appVersion: string;
    windowManager: WindowManager;
    libraryCacheManager: LibraryCacheManager;
    similarity: SimilarityService;
    libraryController: LibraryController;
    settingsController: SettingsController;
    analysisController: AnalysisController;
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

@Controller('agentApi')
export class AgentApiController extends BaseController {
    private readonly store: AgentSettingsStore;
    private readonly discovery: AgentDiscovery;
    private readonly registry = new ToolRegistry();
    private readonly libraryService: AgentLibraryService;
    private readonly bridge: AgentBridge;
    private readonly appVersion: string;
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
        this.store = new AgentSettingsStore(options.userDataDir);
        this.discovery = new AgentDiscovery(options.userDataDir);
        this.libraryService = new AgentLibraryService({
            libraryCacheManager: options.libraryCacheManager,
            similarity: options.similarity,
            libraryController: options.libraryController,
            settingsController: options.settingsController,
            analysisController: options.analysisController,
            userDataDir: options.userDataDir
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

    @IpcHandle('agentApi:rotateToken')
    async rotateToken(): Promise<AgentApiSettingsView> {
        return this.enqueue(async () => {
            let rotated: AgentApiSettingsRecord;
            try {
                rotated = this.store.rotateToken();
            } catch (error) {
                return {...this.buildView(), error: describeError(error)};
            }
            this.settings = rotated;
            if (this.server) {
                this.server.setToken(rotated.token);
            }
            return this.buildView();
        });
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
    }

    private async callBridge(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (!this.bridge.isReady()) {
            await this.bridge.waitReady(3000);
        }
        return this.bridge.request(method, params);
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

    private async toolPlaylistPlay(args: Record<string, unknown>): Promise<unknown> {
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
                    const byPath = tracks.findIndex(track =>
                        typeof track.filePath === 'string' && normalizePath(track.filePath) === normalized);
                    if (byPath < 0) {
                        throw new ToolError('TRACK_NOT_FOUND', 'Start track was not found in the resolved queue', {
                            unresolved: [reference]
                        });
                    }
                    startIndex = byPath;
                }
            } else {
                throw new ToolError('INVALID_ARGUMENT', 'start must be an index number or a track reference string');
            }
        }

        const params: Record<string, unknown> = {tracks, startIndex, mode};
        if (mode === 'radio' && args.explore !== undefined) {
            params.explore = args.explore;
        }

        if (!this.bridge.isReady()) {
            await this.bridge.waitReady(3000);
        }
        const result = await this.bridge.request<unknown>('playback.playPlaylist', params);
        if (hasPlaylist && resolved.missingTrackIds && resolved.missingTrackIds.length > 0 && isRecord(result)) {
            return {...result, missingTrackIds: resolved.missingTrackIds};
        }
        return result;
    }

    private async launchServer(settings: AgentApiSettingsRecord): Promise<void> {
        this.closeServerAndDiscovery();
        const server = new AgentApiServer({
            registry: this.registry,
            token: settings.token,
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
        const view: AgentApiSettingsView = {
            enabled: settings?.enabled ?? false,
            port: settings?.port ?? AGENT_API_DEFAULT_PORT,
            running,
            actualPort,
            mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
            restBase: baseUrl ? `${baseUrl}/api/v1` : null,
            token: settings?.token ?? ''
        };
        if (this.lastError) {
            view.error = this.lastError;
        }
        return view;
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = this.opChain.then(task, task);
        this.opChain = run.then(() => undefined, () => undefined);
        return run;
    }
}
