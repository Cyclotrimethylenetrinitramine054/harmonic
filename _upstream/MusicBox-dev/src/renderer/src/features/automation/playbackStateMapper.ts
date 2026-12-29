/**
 * Agent 播放状态的纯映射函数（不依赖 Electron / 运行时单例，便于纯 Node 单测）。
 *
 * 输入是渲染层 PlaybackStore 的快照，输出是 docs/33 §3.3.4 约定的 `PlaybackState`。
 */

import type {PlayMode} from '@api/types/playback';
import type {Track} from '@api/types/track';

export const AGENT_PLAY_MODES: readonly PlayMode[] = ['sequence', 'shuffle', 'repeat-one', 'radio'];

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

export interface AgentPlaybackState {
    isPlaying: boolean;
    current: AgentTrackSummary | null;
    currentIndex: number;
    queueLength: number;
    position: number;
    duration: number;
    volume: number;
    mode: PlayMode;
    queue?: AgentTrackSummary[];
}

export interface PlaybackStateMapOptions {
    includeQueue?: boolean;
    queueLimit?: number;
}

function asFiniteNumber(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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

export function buildAgentPlaybackState(
    state: PlaybackSnapshotSource,
    options: PlaybackStateMapOptions = {}
): AgentPlaybackState {
    const playlist = Array.isArray(state.playlist) ? state.playlist : [];
    const mode = isAgentPlayMode(state.playMode) ? state.playMode : 'sequence';
    const result: AgentPlaybackState = {
        isPlaying: state.isPlaying === true,
        current: buildTrackSummary(state.currentTrack),
        currentIndex: typeof state.currentIndex === 'number' && Number.isFinite(state.currentIndex)
            ? state.currentIndex
            : -1,
        queueLength: playlist.length,
        position: asFiniteNumber(state.position, 0),
        duration: asFiniteNumber(state.duration, 0),
        volume: asFiniteNumber(state.volume, 0.7),
        mode
    };

    if (options.includeQueue === true) {
        const limit = typeof options.queueLimit === 'number'
            ? Math.max(0, Math.floor(options.queueLimit))
            : playlist.length;
        const items = (limit > 0 ? playlist.slice(0, limit) : [])
            .map((track) => buildTrackSummary(track))
            .filter((summary): summary is AgentTrackSummary => summary !== null);
        result.queue = items;
    }

    return result;
}
