/**
 * 渲染端 Agent 命令服务：接收主进程经 preload 转发的请求，按 method 分发给现有播放控制层。
 *
 * 约定（docs/33 §5.3）：
 * - 写命令（play/pause/toggle/next/previous/seek/setVolume/setMode/playPlaylist）经单条 FIFO 队列串行执行；
 *   `playback.getState` 直接读当前 store，不排队。
 * - 状态一律以 `playbackStoreProvider.getState()` 为准，不读主进程缓存。
 * - 只有 AppLifecycleController 完成启动恢复后调用 `notifyReady()`，此前所有请求返回 RENDERER_NOT_READY。
 * - 播放器调用只走现有 PlaybackController / MusicBoxAPI / radioExploreStore，不新造播放逻辑。
 */

import type {PlayMode} from '@api/types/playback';
import type {Track} from '@api/types/track';
import {api} from '@api/api';
import type {RadioReorderOutcome} from '@api/MusicBoxAPI';
import {playbackController} from '@/features/playback/PlaybackController';
import {playbackStoreProvider} from '@/features/playback/service/PlaybackStoreProvider';
import type {PlaybackState} from '@/features/playback/PlaybackStore';
import {getRadioExplore, setRadioExplore} from '@/features/radio/radioExploreStore';
import {
    AGENT_PLAY_MODES,
    buildAgentPlaybackState,
    isAgentPlayMode
} from './playbackStateMapper';
import type {AgentPlaybackState} from './playbackStateMapper';

export type {AgentPlaybackState, AgentTrackSummary} from './playbackStateMapper';

/** 电台重排等待上限（与 docs/33 §3.2 约定一致） */
const RADIO_REORDER_TIMEOUT_MS = 10000;
/** 播放/暂停后等待 store 反映期望状态的上限；超时不报错，返回读取到的实际状态 */
const STATE_SETTLE_TIMEOUT_MS = 800;
/** next/previous 因 _trackSwitchLock 返回 false 时的重试间隔 */
const TRACK_STEP_RETRY_DELAY_MS = 300;

const WRITE_METHODS = new Set<string>([
    'playback.play',
    'playback.pause',
    'playback.toggle',
    'playback.next',
    'playback.previous',
    'playback.seek',
    'playback.setVolume',
    'playback.setMode',
    'playback.playPlaylist'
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

type AgentBridgeRespondPayload =
    | { id: string; ok: true; result: unknown }
    | { id: string; ok: false; error: AgentCommandErrorPayload };

class AgentCommandError extends Error {
    readonly code: string;
    readonly details?: unknown;

    constructor(code: string, message: string, details?: unknown) {
        super(message);
        this.name = 'AgentCommandError';
        this.code = code;
        this.details = details;
    }
}

export class AgentCommandService {
    private started = false;
    private ready = false;
    private unsubscribe: (() => void) | null = null;
    private writeChain: Promise<void> = Promise.resolve();

    start(): void {
        if (this.started) return;
        const bridge = this.getBridge();
        if (!bridge) {
            console.warn('⚠️ AgentCommandService: window.electronAPI.agentBridge 不可用，未启动');
            return;
        }
        this.started = true;
        this.unsubscribe = bridge.onRequest((request) => {
            void this.handleRequest(request);
        });
        console.log('🤖 AgentCommandService: 已开始监听主进程请求');
    }

    stop(): void {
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
            if (!WRITE_METHODS.has(method)) {
                throw new AgentCommandError('NOT_FOUND', `未知的渲染端命令: ${method || '(empty)'}`);
            }

            const params = this.asObject(request.params);
            const result = await this.enqueueWrite(() => this.dispatchWrite(method, params));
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

    private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
        const run = this.writeChain.then(task);
        this.writeChain = run.then(() => undefined, () => undefined);
        return run;
    }

    private async dispatchWrite(method: string, params: Record<string, unknown>): Promise<unknown> {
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
                return await this.commandSetMode(params);
            case 'playback.playPlaylist':
                return await this.commandPlayPlaylist(params);
            default:
                throw new AgentCommandError('NOT_FOUND', `未知的渲染端命令: ${method}`);
        }
    }

    // ---------------------------------------------------------------------
    // 读状态
    // ---------------------------------------------------------------------

    private commandGetState(params: Record<string, unknown>): AgentPlaybackState {
        if (params.includeQueue !== undefined && typeof params.includeQueue !== 'boolean') {
            throw new AgentCommandError('INVALID_ARGUMENT', 'includeQueue 必须是布尔值');
        }
        let queueLimit: number | undefined;
        if (params.queueLimit !== undefined) {
            if (
                typeof params.queueLimit !== 'number'
                || !Number.isInteger(params.queueLimit)
                || params.queueLimit < 1
            ) {
                throw new AgentCommandError('INVALID_ARGUMENT', 'queueLimit 必须是 ≥1 的整数');
            }
            queueLimit = params.queueLimit;
        }
        return this.snapshot({includeQueue: params.includeQueue === true, queueLimit});
    }

    private snapshot(options: {includeQueue?: boolean; queueLimit?: number} = {}): AgentPlaybackState {
        return buildAgentPlaybackState(playbackStoreProvider.getState(), options);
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
    // 写命令：模式与队列
    // ---------------------------------------------------------------------

    private async commandSetMode(params: Record<string, unknown>): Promise<{state: AgentPlaybackState; radio?: AgentRadioInfo}> {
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

        const radio = await this.enterRadioAndWait();
        await this.tick();
        return {state: this.snapshot(), radio};
    }

    private async commandPlayPlaylist(
        params: Record<string, unknown>
    ): Promise<{state: AgentPlaybackState; radio?: AgentRadioInfo; warnings?: string[]}> {
        const rawTracks = params.tracks;
        if (!Array.isArray(rawTracks)) {
            throw new AgentCommandError('INVALID_ARGUMENT', 'tracks 必须是曲目数组');
        }
        if (rawTracks.length === 0) {
            throw new AgentCommandError('QUEUE_EMPTY', '播放列表为空，无法播放', {step: 'validate'});
        }
        const tracks: Track[] = rawTracks.map((item, index) => this.normalizePlaylistTrack(item, index));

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

        // 1. 先切模式：电台走「先 sequence 再 radio」，避免旧电台重排/防抖干扰
        if (mode === 'radio') {
            if (explore !== undefined) {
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
            return {state: this.snapshot()};
        }

        // 3. 显式进入电台模式并等待重排落定
        const radio = await this.enterRadioAndWait();
        await this.tick();
        const result: {state: AgentPlaybackState; radio?: AgentRadioInfo; warnings?: string[]} = {
            state: this.snapshot(),
            radio
        };
        if (!radio.applied) {
            result.warnings = [this.describeRadioWarning(radio.reason)];
        }
        return result;
    }

    // ---------------------------------------------------------------------
    // 电台等待
    // ---------------------------------------------------------------------

    /**
     * 调用 setPlayMode('radio') 触发重排并等待结果。
     * 超时抛 TIMEOUT（details 带当前 state，不谎报成功）；条件不满足导致未重排返回 applied=false。
     */
    private async enterRadioAndWait(): Promise<AgentRadioInfo> {
        // 若上一轮电台重排仍在进行（例如 UI 触发的），先等它收尾；此时模式已是 sequence，
        // 旧重排会自行放弃。否则新的 setPlayMode('radio') 会复用旧 in-flight 而不会启动新重排。
        if (api.isRadioReorderInFlight()) {
            await api.waitForRadioReorder(Math.min(2000, RADIO_REORDER_TIMEOUT_MS));
        }
        const beforeRevision = api.getRadioReorderRevision();
        const ok = playbackController.setPlayMode('radio');
        if (!ok) {
            throw new AgentCommandError('PLAYBACK_FAILED', '切换到电台模式失败', {
                step: 'setMode',
                mode: 'radio',
                state: this.snapshot()
            });
        }

        const triggered = api.getRadioReorderRevision() !== beforeRevision;
        if (!triggered) {
            // setPlayMode 没有启动新的重排（例如已有重排在途被复用时 revision 不变）
            return {
                applied: false,
                explore: getRadioExplore(),
                poolCount: this.countPlayableQueuePaths(),
                chainCount: 0,
                reason: 'not-triggered'
            };
        }

        const wait = await api.waitForRadioReorder(RADIO_REORDER_TIMEOUT_MS, beforeRevision);
        if (!wait.completed) {
            throw new AgentCommandError('TIMEOUT', `相似电台重排超时（${RADIO_REORDER_TIMEOUT_MS}ms）`, {
                phase: 'radio-reorder',
                timeoutMs: RADIO_REORDER_TIMEOUT_MS,
                explore: getRadioExplore(),
                state: this.snapshot()
            });
        }

        return this.buildRadioInfo(wait.outcome);
    }

    private buildRadioInfo(outcome: RadioReorderOutcome | null): AgentRadioInfo {
        const explore = getRadioExplore();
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

    private normalizePlaylistTrack(item: unknown, index: number): Track {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new AgentCommandError('INVALID_ARGUMENT', `tracks[${index}] 必须是曲目对象`);
        }
        const raw = item as Record<string, unknown>;
        const filePath = typeof raw.filePath === 'string' && raw.filePath.trim()
            ? raw.filePath
            : (typeof raw.path === 'string' && raw.path.trim() ? raw.path : '');
        if (!filePath) {
            throw new AgentCommandError('INVALID_ARGUMENT', `tracks[${index}].filePath 必须是非空字符串`);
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
