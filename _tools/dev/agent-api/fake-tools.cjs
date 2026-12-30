'use strict';

/**
 * 假工具实现（P0 + P1：37 个工具 = 原 19 + 5 个 P0 播放队列/操作查询工具 + 2 个 job_status/job_cancel
 * + 2 个播放可靠性工具 playback_cancel_pending / playback_wait_for_change + 1 个 library_similar_tracks
 * + 8 个曲库写与详情工具）。
 * 给 ToolRegistry 注册全部 37 个工具的假 handler，返回固定假数据或按参数触发业务错误；
 * 供 test-protocol.cjs、test-mcp-client.mjs、test-dsh-client.mjs 共用，不接触真实曲库 / 播放器 / Electron。
 */

const EXPECTED_TOOL_NAMES = [
    'system_info',
    'library_get_folders',
    'library_search_tracks',
    'library_similar_tracks',
    'library_list_playlists',
    'library_get_playlist',
    'library_get_track',
    'library_get_favorites',
    'library_get_recent',
    'library_set_favorite',
    'library_create_playlist',
    'library_add_to_playlist',
    'library_remove_from_playlist',
    'library_rename_playlist',
    'library_add_tracks',
    'library_add_folder',
    'analysis_status',
    'analysis_run',
    'playlist_play',
    'playback_get_state',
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
    'playback_remove_from_queue',
    'playback_get_operation',
    'job_status',
    'job_cancel',
    'playback_cancel_pending',
    'playback_wait_for_change'
];

const ADMIN_ONLY_TOOL_NAMES = ['library_add_tracks', 'library_add_folder', 'analysis_run'];
const CONTROL_TOOL_NAMES = EXPECTED_TOOL_NAMES.filter(name => !ADMIN_ONLY_TOOL_NAMES.includes(name));

const APP_VERSION = '0.2.16-p0test';

const callCounts = new Map();

function countOf(name) {
    return callCounts.get(name) ?? 0;
}

function resetCounts() {
    callCounts.clear();
}

function buildFakeHandlers(ToolError) {
    return {
        system_info: () => ({
            version: APP_VERSION,
            running: true,
            library: {totalTracks: 0, analyzedTracks: 0},
            playlists: [],
            radio: {ready: false},
            analysis: {running: false, phase: 'idle'}
        }),
        library_get_folders: args => ({folders: [], missing: [], scannedDirectories: [], totalTracks: 0, analyzedTracks: 0, echo: args}),
        library_search_tracks: args => {
            if (args.text === 'fail-internal') throw new Error('boom secret stack');
            if (args.text === 'not-ready') throw new ToolError('RENDERER_UNAVAILABLE', 'renderer not ready');
            if (args.text === 'timeout') throw new ToolError('TIMEOUT', 'slow');
            if (args.text === 'ambiguous') throw new ToolError('PLAYLIST_AMBIGUOUS', 'ambiguous');
            if (args.text === 'queue-empty') throw new ToolError('QUEUE_EMPTY', 'empty queue');
            if (args.text === 'cancelled') throw new ToolError('CANCELLED', 'command superseded', {reason: 'superseded'});
            if (args.text === 'slow') return new Promise(resolve => setTimeout(() => resolve({slow: true}), 500));
            return {total: 1, offset: 0, limit: 50, items: [], echo: args};
        },
        library_similar_tracks: args => {
            if (args.seed === 'missing') throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: ['missing']});
            return {seed: {fileId: args.seed}, results: [], echo: args};
        },
        library_list_playlists: args => ({playlists: [], echo: args}),
        library_get_playlist: args => {
            if (args.name === 'missing') throw new ToolError('PLAYLIST_NOT_FOUND', 'playlist not found');
            return {echo: args};
        },
        library_get_track: args => {
            if (!args.fileId && !args.filePath) {
                throw new ToolError('INVALID_ARGUMENT', '必须提供 fileId 或 filePath 之一', {fields: ['fileId', 'filePath']});
            }
            if (args.fileId === 'missing' || args.filePath === 'C:\\Music\\missing.mp3') {
                throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: [args.fileId ?? args.filePath]});
            }
            return {
                track: {fileId: args.fileId ?? 'id-a', filePath: args.filePath ?? 'C:\\Music\\a.mp3', title: 'A'},
                analyzed: false,
                tags: null,
                tagSource: 'none',
                tagSources: {},
                cover: null,
                lyrics: null,
                echo: args
            };
        },
        library_get_favorites: args => ({total: 0, limit: args.limit ?? 20, items: [], echo: args}),
        library_get_recent: args => ({total: 0, limit: args.limit ?? 20, items: [], echo: args}),
        library_set_favorite: args => ({
            favorite: args.favorite,
            count: args.favorite ? 1 : 0,
            track: {fileId: 'id-a', filePath: 'C:\\Music\\a.mp3', fileName: 'a.mp3', title: 'A', artist: 'Artist', album: 'Album', duration: 100},
            echo: args
        }),
        library_create_playlist: args => {
            if (args.name === 'Existing') throw new ToolError('PLAYLIST_NAME_CONFLICT', 'playlist name exists', {name: args.name});
            return {playlist: {id: 'pl-new', name: args.name, description: args.description ?? '', trackCount: 0, createdAt: 1, updatedAt: 1}, echo: args};
        },
        library_add_to_playlist: args => ({
            playlist: {id: 'pl-1', name: 'List', description: '', trackCount: 1, createdAt: 1, updatedAt: 2},
            added: [],
            skipped: [],
            changed: false,
            echo: args
        }),
        library_remove_from_playlist: args => ({
            playlist: {id: 'pl-1', name: 'List', description: '', trackCount: 0, createdAt: 1, updatedAt: 2},
            removed: [],
            skipped: [],
            changed: false,
            echo: args
        }),
        library_rename_playlist: args => ({
            playlist: {id: 'pl-1', name: args.newName, description: '', trackCount: 0, createdAt: 1, updatedAt: 2},
            changed: true,
            echo: args
        }),
        library_add_tracks: args => ({added: [], existing: [], failed: [], outsideRegisteredFolders: [], analysis: {started: false, reason: 'no_new_tracks'}, echo: args}),
        library_add_folder: args => ({folderPath: args.path, addedCount: 0, totalCountAfter: 0, registered: true, analysis: {started: false, reason: 'no_new_tracks'}, echo: args}),
        analysis_status: args => ({running: false, echo: args}),
        analysis_run: args => ({started: true, echo: args}),
        playlist_play: args => {
            if (Array.isArray(args.tracks) && args.tracks[0] === 'fail') {
                throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: ['fail']});
            }
            const queueMode = args.queueMode ?? 'replace';
            if (queueMode === 'replace') {
                return {state: 'playing', queueMode: 'replace', operationId: 'op-fake-1', echo: args};
            }
            return {state: 'playing', queueMode, echo: args};
        },
        playback_get_state: args => ({isPlaying: false, queueLength: 0, state: 'playing', echo: args}),
        playback_play: args => ({state: 'playing', echo: args}),
        playback_pause: args => ({state: 'paused', echo: args}),
        playback_toggle: args => ({state: 'toggled', echo: args}),
        playback_next: args => ({state: 'next', echo: args}),
        playback_previous: args => ({state: 'previous', echo: args}),
        playback_seek: args => ({state: 'seek', echo: args}),
        playback_set_volume: args => ({state: 'volume', echo: args}),
        playback_set_mode: args => ({state: 'mode', echo: args}),
        playback_play_track: args => ({isPlaying: true, queueLength: 1, queueMode: args.queueMode ?? 'insertNext', echo: args}),
        playback_insert_next: args => ({inserted: args.track ? 1 : (args.tracks?.length ?? 0), echo: args}),
        playback_jump_to: args => ({isPlaying: true, echo: args}),
        playback_remove_from_queue: args => ({isPlaying: false, echo: args}),
        playback_get_operation: args => ({operationId: args.operationId, status: 'completed', method: 'playback.playPlaylist', echo: args}),
        job_status: args => ({
            jobId: args.jobId,
            tool: 'library_add_folder',
            status: 'completed',
            phase: 'completed',
            progress: {processed: 1, total: 1, added: 1, existing: 0, failed: 0},
            startedAt: '2026-01-01T00:00:00.000Z',
            finishedAt: '2026-01-01T00:00:01.000Z',
            cancelRequested: false,
            echo: args
        }),
        job_cancel: args => ({
            jobId: args.jobId,
            tool: 'library_add_folder',
            status: 'canceling',
            phase: 'scanning',
            progress: {processed: 0, total: 2, added: 0, existing: 0, failed: 0},
            startedAt: '2026-01-01T00:00:00.000Z',
            cancelRequested: true,
            cancelNote: '已请求取消：当前批次结束后停止',
            echo: args
        }),
        playback_cancel_pending: args => ({cancelledCount: 0, cancelled: [], echo: args}),
        playback_wait_for_change: args => ({
            changed: false,
            revision: args.sinceRevision ?? 0,
            state: {isPlaying: false, revision: args.sinceRevision ?? 0},
            echo: args
        })
    };
}

function registerFakeTools(registry, ToolError) {
    const handlers = buildFakeHandlers(ToolError);
    for (const definition of registry.list()) {
        const handler = handlers[definition.name];
        if (typeof handler !== 'function') {
            throw new Error(`Fake handler missing for tool: ${definition.name}`);
        }
        registry.register(definition.name, args => {
            callCounts.set(definition.name, countOf(definition.name) + 1);
            return handler(args);
        });
    }
}

module.exports = {
    EXPECTED_TOOL_NAMES,
    ADMIN_ONLY_TOOL_NAMES,
    CONTROL_TOOL_NAMES,
    APP_VERSION,
    registerFakeTools,
    countOf,
    resetCounts
};
