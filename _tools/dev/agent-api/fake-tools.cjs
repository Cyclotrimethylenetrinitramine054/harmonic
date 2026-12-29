'use strict';

/**
 * 假工具实现：给 ToolRegistry 注册全部 19 个工具，返回固定假数据或按参数触发业务错误。
 * 供 test-protocol.cjs 与 test-mcp-client.mjs 共用，不接触真实曲库 / 播放器 / Electron。
 */

const EXPECTED_TOOL_NAMES = [
    'system_info',
    'library_get_folders',
    'library_search_tracks',
    'library_list_playlists',
    'library_get_playlist',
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
    'playback_set_mode'
];

const APP_VERSION = '0.2.16-w5test';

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
            if (args.text === 'slow') return new Promise(resolve => setTimeout(() => resolve({slow: true}), 500));
            return {total: 1, offset: 0, limit: 50, items: [], echo: args};
        },
        library_list_playlists: args => ({playlists: [], echo: args}),
        library_get_playlist: args => {
            if (args.name === 'missing') throw new ToolError('PLAYLIST_NOT_FOUND', 'playlist not found');
            return {echo: args};
        },
        library_add_tracks: args => ({added: [], existing: [], failed: [], outsideRegisteredFolders: [], analysis: {started: false, reason: 'no_new_tracks'}, echo: args}),
        library_add_folder: args => ({addedCount: 0, totalCountAfter: 0, registered: true, analysis: {started: false, reason: 'no_new_tracks'}, echo: args}),
        analysis_status: args => ({running: false, echo: args}),
        analysis_run: args => ({started: true, echo: args}),
        playlist_play: args => {
            if (Array.isArray(args.tracks) && args.tracks[0] === 'fail') {
                throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: ['fail']});
            }
            return {state: 'playing', echo: args};
        },
        playback_get_state: args => ({state: 'playing', echo: args}),
        playback_play: () => ({state: 'playing'}),
        playback_pause: () => ({state: 'paused'}),
        playback_toggle: () => ({state: 'toggled'}),
        playback_next: () => ({state: 'next'}),
        playback_previous: () => ({state: 'previous'}),
        playback_seek: args => ({state: 'seek', echo: args}),
        playback_set_volume: args => ({state: 'volume', echo: args}),
        playback_set_mode: args => ({state: 'mode', echo: args})
    };
}

function registerFakeTools(registry, ToolError) {
    const handlers = buildFakeHandlers(ToolError);
    for (const definition of registry.list()) {
        registry.register(definition.name, handlers[definition.name]);
    }
}

module.exports = {EXPECTED_TOOL_NAMES, APP_VERSION, registerFakeTools};
