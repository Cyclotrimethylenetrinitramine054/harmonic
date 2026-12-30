/**
 * Agent 播放状态的纯映射函数（不依赖 Electron / 运行时单例，便于纯 Node 单测）。
 *
 * 输入是渲染层 PlaybackStore 的快照，输出是 docs/33 §3.3.4 + docs/35 P0 A2 扩展后的 `PlaybackState`：
 * - revision：由调用方（AgentCommandService 的 store 订阅）维护并传入；
 * - upcoming / upcomingCount / upcomingMode：根据当前模式预测“接下来会播放什么”：
 *   * sequence：从 currentIndex+1 循环取最多 upcomingLimit 项（单曲队列时按 limit 重复当前曲——
 *     与实际 next 的 `(i+1)%n` 行为一致）；
 *   * repeat-one：当前有曲且 limit>0 时只返回 `[current]` 一项（count=1，mode=exact）；
 *   * radio：只取当前队列中 current 之后的曲目，顺序、最多 limit、不环绕（续接未知）；
 *   * shuffle：`upcoming: []`、`upcomingCount: 0`、`upcomingMode: 'unpredictable'`；
 *   * 空队列 / 无当前曲：`upcoming: []`、count 0、upcomingMode='exact'。
 */

import type {PlayMode} from '@api/types/playback';
import type {Track} from '@api/types/track';

export const AGENT_PLAY_MODES: readonly PlayMode[] = ['sequence', 'shuffle', 'repeat-one', 'radio'];

/** includeQueue=true 且未传 queueLimit 时的默认上限（不再是全量） */
export const DEFAULT_AGENT_QUEUE_LIMIT = 50;
/** 队列返回的硬上限 */
export const MAX_AGENT_QUEUE_LIMIT = 500;
/** 未传 upcomingLimit 时的默认预览条数 */
export const DEFAULT_AGENT_UPCOMING_LIMIT = 3;
/** upcomingLimit 的硬上限 */
export const MAX_AGENT_UPCOMING_LIMIT = 20;

export function isAgentPlayMode(value: unknown): value is PlayMode {
    return typeof value === 'string' && (AGENT_PLAY_MODES as readonly string[]).includes(value);
}

/** 播放队列/当前曲目对外暴露的曲目摘要（与主进程 TrackSummary 对齐，fileId/fileName 可选） */
export interface AgentTrackSummary {
    fileId?: string;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
}

/** 渲染端 Store 快照的最小结构（Readonly<PlaybackState> 结构性兼容） */
export interface PlaybackSnapshotSource {
    currentTrack: Track | null;
    currentIndex: number;
    playlist: Track[];
    isPlaying: boolean;
    position: number;
    duration: number;
    volume: number;
    playMode: PlayMode;
}

export type AgentUpcomingMode = 'exact' | 'unpredictable';

export interface AgentPlaybackState {
    isPlaying: boolean;
    current: AgentTrackSummary | null;
    currentIndex: number;
    queueLength: number;
    position: number;
    duration: number;
    volume: number;
    mode: PlayMode;
    /** 本渲染进程会话内单调递增；只对“有意义的状态变化”递增，播放位置 tick 不递增 */
    revision: number;
    upcoming: AgentTrackSummary[];
    upcomingCount: number;
    upcomingMode: AgentUpcomingMode;
    queue?: AgentTrackSummary[];
}

export interface PlaybackStateMapOptions {
    includeQueue?: boolean;
    queueLimit?: number;
    upcomingLimit?: number;
    revision?: number;
}

function asFiniteNumber(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(value)));
}

function basename(filePath: string): string {
    if (!filePath) return '';
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1] || '';
}

export function buildTrackSummary(track: Track | null | undefined): AgentTrackSummary | null {
    if (!track || typeof track !== 'object') return null;

    const raw = track as Track & {path?: unknown; fileId?: unknown; fileName?: unknown};
    const rawPath = typeof raw.filePath === 'string' && raw.filePath
        ? raw.filePath
        : (typeof raw.path === 'string' ? raw.path : '');
    const fileName = typeof raw.fileName === 'string' && raw.fileName
        ? raw.fileName
        : basename(rawPath);
    const fileId = typeof raw.fileId === 'string' && raw.fileId ? raw.fileId : undefined;

    return {
        ...(fileId ? {fileId} : {}),
        filePath: rawPath,
        fileName,
        title: typeof raw.title === 'string' ? raw.title : '',
        artist: typeof raw.artist === 'string' ? raw.artist : '',
        album: typeof raw.album === 'string' ? raw.album : '',
        duration: asFiniteNumber(raw.duration, 0)
    };
}

function buildUpcoming(
    playlist: Track[],
    currentIndex: number,
    mode: PlayMode,
    limit: number,
    currentSummary: AgentTrackSummary | null
): {upcoming: AgentTrackSummary[]; upcomingMode: AgentUpcomingMode} {
    const hasQueue = playlist.length > 0;
    const hasCurrent = currentSummary !== null && hasQueue;
    if (!hasCurrent) {
        return {upcoming: [], upcomingMode: 'exact'};
    }

    if (mode === 'shuffle') {
        return {upcoming: [], upcomingMode: 'unpredictable'};
    }

    if (limit <= 0) {
        return {upcoming: [], upcomingMode: 'exact'};
    }

    const summaryAt = (index: number): AgentTrackSummary | null => buildTrackSummary(playlist[index]);
    const validIndex = currentIndex >= 0 && currentIndex < playlist.length;
    const upcoming: AgentTrackSummary[] = [];

    switch (mode) {
        case 'repeat-one':
            // 单曲循环：下一首永远是当前曲
            upcoming.push(currentSummary as AgentTrackSummary);
            break;
        case 'sequence':
            if (validIndex) {
                for (let step = 1; step <= limit; step += 1) {
                    const summary = summaryAt((currentIndex + step) % playlist.length);
                    if (summary) upcoming.push(summary);
                }
            }
            break;
        case 'radio':
            if (validIndex) {
                // 只按当前队列顺序往后取，不环绕；队尾续接由 appendRadioContinuation 异步决定
                const end = Math.min(playlist.length, currentIndex + 1 + limit);
                for (let index = currentIndex + 1; index < end; index += 1) {
                    const summary = summaryAt(index);
                    if (summary) upcoming.push(summary);
                }
            }
            break;
        default:
            break;
    }

    return {upcoming, upcomingMode: 'exact'};
}

export function buildAgentPlaybackState(
    state: PlaybackSnapshotSource,
    options: PlaybackStateMapOptions = {}
): AgentPlaybackState {
    const playlist = Array.isArray(state.playlist) ? state.playlist : [];
    const mode = isAgentPlayMode(state.playMode) ? state.playMode : 'sequence';
    const currentIndex = typeof state.currentIndex === 'number' && Number.isFinite(state.currentIndex)
        ? state.currentIndex
        : -1;
    const currentSummary = buildTrackSummary(state.currentTrack);
    const upcomingLimit = clampInteger(options.upcomingLimit, DEFAULT_AGENT_UPCOMING_LIMIT, 0, MAX_AGENT_UPCOMING_LIMIT);
    const {upcoming, upcomingMode} = buildUpcoming(
        playlist,
        currentIndex,
        mode,
        upcomingLimit,
        currentSummary
    );

    const result: AgentPlaybackState = {
        isPlaying: state.isPlaying === true,
        current: currentSummary,
        currentIndex,
        queueLength: playlist.length,
        position: asFiniteNumber(state.position, 0),
        duration: asFiniteNumber(state.duration, 0),
        volume: asFiniteNumber(state.volume, 0.7),
        mode,
        revision: typeof options.revision === 'number' && Number.isFinite(options.revision)
            ? Math.max(1, Math.floor(options.revision))
            : 1,
        upcoming,
        upcomingCount: upcoming.length,
        upcomingMode
    };

    if (options.includeQueue === true) {
        const limit = clampInteger(options.queueLimit, DEFAULT_AGENT_QUEUE_LIMIT, 0, MAX_AGENT_QUEUE_LIMIT);
        const items = (limit > 0 ? playlist.slice(0, limit) : [])
            .map((track) => buildTrackSummary(track))
            .filter((summary): summary is AgentTrackSummary => summary !== null);
        result.queue = items;
    }

    return result;
}
