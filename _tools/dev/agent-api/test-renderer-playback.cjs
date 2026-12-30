'use strict';

/**
 * 渲染端播放可靠性集成测试（A5 + A6，纯 Node，无 Electron）：
 * 通过 _renderer-loader.cjs 直接加载真实 `AgentCommandService` / `AgentWriteQueue` / `PlaybackRevisionTracker` /
 * `RadioReorderControl` / `playbackStateMapper` / `queueOperations`，只把播放器运行时依赖（api / PlaybackController /
 * PlaybackStoreProvider / radioExploreStore / window.electronAPI.agentBridge）替换为可控假件。
 *
 * 覆盖：
 * - A5 命令淘汰规则（transport 互相淘汰、独立任务保留、正在执行不硬取消、数值/队列摘要）；
 * - A5 playback_cancel_pending（立即取消待执行、返回数量+摘要、幂等/空队列、不中止正在执行）；
 * - A5 radio 重排：playlist_play(radio) 等待中被 pause / 新的 playlist_play 取代 → 旧命令 CANCELLED、
 *   operation 记录 cancelled、invalidateRadioReorders 被调用、旧任务完成后不覆盖新队列；
 * - A6 playback_wait_for_change：立即返回、超时、忽略 position tick、暂停/切歌/队列/模式唤醒、多等待者、
 *   连续调用不丢事件、参数校验 INVALID_ARGUMENT、stop 清理等待者与订阅；
 * - playlist_play 默认行为不变。
 *
 * 运行：node _tools/dev/agent-api/test-renderer-playback.cjs
 */

const assert = require('assert');
const path = require('path');
const {install, setStub, rendererPath} = require('./_renderer-loader.cjs');

install();
const {RadioReorderControl} = require(rendererPath('features', 'radio', 'radioReorderControl.ts'));

// ---------------------------------------------------------------------------
// 可控假环境
// ---------------------------------------------------------------------------

function makeTrack(id) {
    return {
        fileId: `id-${id}`,
        filePath: `C:\\Music\\${id}.mp3`,
        fileName: `${id}.mp3`,
        title: `Title ${id}`,
        artist: 'Artist',
        album: 'Album',
        duration: 200
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function initialState() {
    return {
        currentTrack: null,
        currentIndex: -1,
        playlist: [],
        isPlaying: false,
        position: 0,
        duration: 0,
        volume: 0.7,
        playMode: 'sequence'
    };
}

const env = {
    state: initialState(),
    listeners: new Set(),
    radio: null,
    radioGate: deferred(),
    radioExplore: 0.35,
    radioInvalidateCalls: 0,
    radioStartCount: 0,
    radioOverride: null,
    cancelScheduledCalls: 0,
    callLog: [],
    unmatchedResponses: [],
    service: null
};

function emitState(patch, change) {
    env.state = {...env.state, ...patch};
    for (const listener of Array.from(env.listeners)) {
        listener(env.state, change);
    }
}

const fakeStore = {
    getState: () => env.state,
    subscribe(listener) {
        env.listeners.add(listener);
        return () => {
            env.listeners.delete(listener);
        };
    }
};

function startRadioTask() {
    env.radioStartCount += 1;
    const gate = env.radioGate;
    env.radio.start(async (epoch) => {
        await gate.promise;
        if (!env.radio.isCurrent(epoch)) {
            return {started: true, applied: false, reason: 'stale', poolCount: 2, chainCount: 0, leftoverCount: 0};
        }
        // 用反转队列表示“重排已应用”，便于断言旧结果是否覆盖新队列
        const reversed = [...env.state.playlist].reverse();
        emitState({playlist: reversed}, {type: 'playlistChanged', payload: reversed});
        return {
            started: true,
            applied: true,
            reason: 'completed',
            poolCount: reversed.length,
            chainCount: reversed.length,
            leftoverCount: 0
        };
    });
}

const fakeController = {
    async play() {
        env.callLog.push('play');
        emitState({isPlaying: true}, {type: 'playbackStateChanged', payload: 'playing'});
        return true;
    },
    async pause() {
        env.callLog.push('pause');
        emitState({isPlaying: false}, {type: 'playbackStateChanged', payload: 'paused'});
        return true;
    },
    setPlayMode(mode) {
        env.callLog.push(`setPlayMode:${mode}`);
        const wasRadio = env.state.playMode === 'radio';
        emitState({playMode: mode}, {type: 'playModeChanged', payload: mode});
        if (mode === 'radio' && !wasRadio) {
            startRadioTask();
        }
        return true;
    },
    async setPlaylist(tracks, startIndex = -1) {
        env.callLog.push(`setPlaylist:${tracks.length}:${startIndex}`);
        emitState({playlist: tracks, currentIndex: startIndex}, {type: 'playlistChanged', payload: tracks});
        return true;
    },
    async loadTrack(filePath) {
        env.callLog.push(`loadTrack:${path.basename(filePath)}`);
        const track = env.state.playlist.find(item => item.filePath === filePath) || null;
        emitState({currentTrack: track}, {type: 'trackChanged', payload: track});
        return true;
    },
    async nextTrack() {
        env.callLog.push('nextTrack');
        const playlist = env.state.playlist;
        if (playlist.length === 0) return false;
        const nextIndex = (Math.max(0, env.state.currentIndex) + 1) % playlist.length;
        emitState({currentIndex: nextIndex, currentTrack: playlist[nextIndex]}, {type: 'trackIndexChanged', payload: nextIndex});
        return true;
    },
    async previousTrack() {
        env.callLog.push('previousTrack');
        return true;
    },
    async seek(position) {
        env.callLog.push('seek');
        emitState({position}, {type: 'positionChanged', payload: position});
        return true;
    },
    async setVolume(volume) {
        env.callLog.push('setVolume');
        emitState({volume}, {type: 'volumeChanged', payload: volume});
        return true;
    }
};

const defaultControllerMethods = {...fakeController};

const fakeApi = {
    async appendToQueue(tracks) {
        env.callLog.push('appendToQueue');
        const playlist = [...env.state.playlist, ...tracks];
        emitState({playlist}, {type: 'playlistChanged', payload: playlist});
        return true;
    },
    async insertTracksAfterCurrent(tracks) {
        env.callLog.push('insertTracksAfterCurrent');
        const playlist = [...env.state.playlist];
        const insertAt = playlist.length === 0
            ? 0
            : (env.state.currentIndex >= 0 ? Math.min(env.state.currentIndex + 1, playlist.length) : 0);
        playlist.splice(insertAt, 0, ...tracks);
        emitState({playlist, currentIndex: env.state.currentIndex}, {type: 'playlistChanged', payload: playlist});
        return true;
    },
    async selectQueueIndexAndLoad(index, autoplay = true) {
        env.callLog.push(`selectQueueIndex:${index}:${autoplay}`);
        const track = env.state.playlist[index];
        if (!track) return false;
        emitState({currentIndex: index, currentTrack: track}, {type: 'trackIndexChanged', payload: index});
        return true;
    },
    async removeQueueIndex(index) {
        env.callLog.push(`removeQueueIndex:${index}`);
        if (!Number.isInteger(index) || index < 0 || index >= env.state.playlist.length) return false;
        const playlist = env.state.playlist.filter((_, i) => i !== index);
        emitState({playlist}, {type: 'playlistChanged', payload: playlist});
        return true;
    },
    getRadioReorderRevision: () => env.radio.getRevision(),
    isRadioReorderInFlight: () => env.radio.isInFlight(),
    setNextRadioExploreOverride(value) {
        env.radioOverride = value;
    },
    cancelScheduledRadioReorders() {
        env.cancelScheduledCalls += 1;
    },
    invalidateRadioReorders() {
        env.radioInvalidateCalls += 1;
        env.radio.invalidate();
    },
    waitForRadioReorder: (timeoutMs, sinceRevision, signal) =>
        env.radio.waitForCompletion(timeoutMs, sinceRevision, signal)
};

const fakeStoreProvider = {
    getState: () => env.state,
    getStore: () => fakeStore
};

setStub('@api/api', {api: fakeApi});
setStub('@/features/playback/PlaybackController', {playbackController: fakeController});
setStub('@/features/playback/service/PlaybackStoreProvider', {playbackStoreProvider: fakeStoreProvider});
setStub('@/features/radio/radioExploreStore', {
    getRadioExplore: () => env.radioExplore,
    setRadioExplore: (value) => {
        env.radioExplore = value;
    }
});
// P1 B1/B2：收藏/最近播放服务依赖 @/shared/cache（真实实现依赖 localStorage 与 @utils/md5）；
// 单测用内存存储替代，仅覆盖 AgentCommandService 的桥命令分发与数据结构。
const rendererLocalCache = new Map();
setStub('@/shared/cache', {
    cacheManager: {
        getLocalCache: (key) => (rendererLocalCache.has(key) ? JSON.parse(JSON.stringify(rendererLocalCache.get(key))) : null),
        setLocalCache: (key, data) => {
            rendererLocalCache.set(key, JSON.parse(JSON.stringify(data)));
        },
        removeLocalCache: (key) => {
            rendererLocalCache.delete(key);
        }
    }
});

// 假 preload 桥：把渲染端响应回给测试
let bridgeHandler = null;
const pendingResponses = new Map();
const fakeBridge = {
    onRequest(callback) {
        bridgeHandler = callback;
        return () => {
            if (bridgeHandler === callback) bridgeHandler = null;
        };
    },
    respond(payload) {
        const resolve = pendingResponses.get(payload.id);
        if (!resolve) {
            env.unmatchedResponses.push(payload);
            return;
        }
        pendingResponses.delete(payload.id);
        resolve(payload);
    },
    notifyReady() {}
};
global.window = {electronAPI: {agentBridge: fakeBridge}};

const {AgentCommandService} = require(rendererPath('features', 'automation', 'AgentCommandService.ts'));

let requestSeq = 0;
function send(method, params) {
    if (!bridgeHandler) throw new Error('bridge handler is not registered');
    const id = `req-${++requestSeq}`;
    return new Promise((resolve) => {
        pendingResponses.set(id, resolve);
        bridgeHandler({id, method, params: params === undefined ? null : params});
    });
}

function withTimeout(promise, ms, label) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label || 'operation'} timed out after ${ms}ms`)), ms);
        })
    ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
    });
}

async function waitUntil(predicate, timeoutMs = 1000, label = 'condition') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await sleep(5);
    }
    throw new Error(`waitUntil timeout: ${label}`);
}

function setup(overrides = {}) {
    if (env.service) {
        env.service.stop();
        env.service = null;
    }
    env.state = {...initialState(), ...overrides};
    env.listeners.clear();
    env.radio = new RadioReorderControl();
    env.radioGate = deferred();
    env.radioExplore = 0.35;
    env.radioInvalidateCalls = 0;
    env.radioStartCount = 0;
    env.radioOverride = null;
    env.cancelScheduledCalls = 0;
    env.callLog = [];
    env.unmatchedResponses = [];
    Object.assign(fakeController, defaultControllerMethods);
    bridgeHandler = null;
    pendingResponses.clear();
    env.service = new AgentCommandService();
    env.service.start();
    env.service.notifyReady();
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
    let timer = null;
    try {
        await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('test timeout (8000ms)')), 8000);
            })
        ]);
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 6).join('\n      ') : error}`);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

(async () => {
    // =====================================================================
    await test('A5 队列：transport 后到淘汰未执行的旧 transport；独立队列编辑保留；正在执行的命令不硬废弃', async () => {
        setup({
            isPlaying: true,
            playlist: [makeTrack('a'), makeTrack('b')],
            currentTrack: makeTrack('a'),
            currentIndex: 0
        });
        const pauseGate = deferred();
        const pauseStarted = deferred();
        fakeController.pause = async () => {
            env.callLog.push('pause');
            pauseStarted.resolve();
            await pauseGate.promise;
            emitState({isPlaying: false}, {type: 'playbackStateChanged', payload: 'paused'});
            return true;
        };

        const pausePromise = send('playback.pause', {});
        await pauseStarted.promise;
        // 正在执行的 pause 尚未结束：队里排 独立任务 + 旧 transport + 新 transport
        const insertPromise = send('playback.insertNext', {tracks: [makeTrack('c')]});
        const playPromise = send('playback.play', {});
        const nextPromise = send('playback.next', {});

        const superseded = await withTimeout(playPromise, 500, 'superseded play response');
        assert.strictEqual(superseded.ok, false);
        assert.strictEqual(superseded.error.code, 'CANCELLED');
        assert.strictEqual(superseded.error.details.reason, 'superseded');
        assert.strictEqual(superseded.error.details.supersededBy, 'playback.next');
        assert.strictEqual(superseded.error.details.method, 'playback.play');

        pauseGate.resolve();
        const [pauseResult, insertResult, nextResult] = await Promise.all([
            withTimeout(pausePromise, 1000, 'pause'),
            withTimeout(insertPromise, 1000, 'insertNext'),
            withTimeout(nextPromise, 1000, 'next')
        ]);
        assert.strictEqual(pauseResult.ok, true, JSON.stringify(pauseResult));
        assert.strictEqual(insertResult.ok, true, JSON.stringify(insertResult));
        assert.strictEqual(nextResult.ok, true, JSON.stringify(nextResult));
        assert.strictEqual(pauseResult.result.isPlaying, false);

        assert.deepStrictEqual(env.callLog, ['pause', 'insertTracksAfterCurrent', 'nextTrack'],
            '被淘汰的 playback.play 不得执行；独立队列编辑须保留且在 next 之前执行');
        assert.ok(insertResult.result.queueLength === 3, 'insertNext 保留：队列应变为 3 首');
    });

    await test('A5 队列：playlist_play(append) 属于独立任务，不被随后的 transport 命令淘汰', async () => {
        setup({
            isPlaying: true,
            playlist: [makeTrack('a'), makeTrack('b')],
            currentTrack: makeTrack('a'),
            currentIndex: 0
        });
        const pauseGate = deferred();
        const pauseStarted = deferred();
        fakeController.pause = async () => {
            env.callLog.push('pause');
            pauseStarted.resolve();
            await pauseGate.promise;
            emitState({isPlaying: false}, {type: 'playbackStateChanged', payload: 'paused'});
            return true;
        };
        const pausePromise = send('playback.pause', {});
        await pauseStarted.promise;
        const appendPromise = send('playback.playPlaylist', {
            tracks: [makeTrack('append1')],
            queueMode: 'append',
            operationId: 'op-append'
        });
        const nextPromise = send('playback.next', {});
        pauseGate.resolve();
        const [pauseResult, appendResult, nextResult] = await Promise.all([pausePromise, appendPromise, nextPromise]);
        assert.strictEqual(pauseResult.ok, true);
        assert.strictEqual(appendResult.ok, true, JSON.stringify(appendResult));
        assert.strictEqual(appendResult.result.queueMode, 'append');
        assert.strictEqual(appendResult.result.operationId, 'op-append');
        assert.strictEqual(appendResult.result.state.queueLength, 3);
        assert.strictEqual(nextResult.ok, true);
        assert.deepStrictEqual(env.callLog, ['pause', 'appendToQueue', 'nextTrack']);
    });

    await test('A5 队列：连续 transport 只执行最后意图（旧 play 被 next 淘汰且不执行）', async () => {
        setup({isPlaying: true, playlist: [makeTrack('a'), makeTrack('b')], currentTrack: makeTrack('a'), currentIndex: 0});
        const pauseGate = deferred();
        const pauseStarted = deferred();
        fakeController.pause = async () => {
            env.callLog.push('pause');
            pauseStarted.resolve();
            await pauseGate.promise;
            return true;
        };
        const pausePromise = send('playback.pause', {});
        await pauseStarted.promise;
        const playPromise = send('playback.play', {});
        const pauseLaterPromise = send('playback.pause', {});
        const superseded = await withTimeout(playPromise, 500, 'play superseded');
        assert.strictEqual(superseded.ok, false);
        assert.strictEqual(superseded.error.code, 'CANCELLED');
        assert.strictEqual(superseded.error.details.supersededBy, 'playback.pause');
        pauseGate.resolve();
        await pausePromise;
        const later = await pauseLaterPromise;
        assert.strictEqual(later.ok, true, JSON.stringify(later));
        assert.ok(!env.callLog.includes('play'), '被淘汰的 playback.play 不应执行');
    });

    // =====================================================================
    await test('A5 cancel_pending：立即取消全部待执行写命令（两类都取消）、返回数量+摘要，不中止正在执行命令', async () => {
        setup({
            isPlaying: true,
            playlist: [makeTrack('a'), makeTrack('b')],
            currentTrack: makeTrack('a'),
            currentIndex: 0
        });
        const pauseGate = deferred();
        const pauseStarted = deferred();
        fakeController.pause = async () => {
            env.callLog.push('pause');
            pauseStarted.resolve();
            await pauseGate.promise;
            emitState({isPlaying: false}, {type: 'playbackStateChanged', payload: 'paused'});
            return true;
        };

        const pausePromise = send('playback.pause', {});
        await pauseStarted.promise;

        const insertPromise = send('playback.insertNext', {tracks: [makeTrack('c')]});
        const radioPromise = send('playback.playPlaylist', {
            tracks: [makeTrack('x'), makeTrack('y')],
            startIndex: 0,
            mode: 'radio',
            queueMode: 'replace',
            operationId: 'op-cancel-1'
        });
        const volumePromise = send('playback.setVolume', {volume: 0.2});

        // cancelPending 不应排在 pause 后面等待（pauseGate 尚未释放）
        const cancelResult = await withTimeout(send('playback.cancelPending', {}), 500, 'cancelPending response');
        assert.strictEqual(cancelResult.ok, true, JSON.stringify(cancelResult));
        assert.strictEqual(cancelResult.result.cancelledCount, 3);
        assert.strictEqual(cancelResult.result.cancelled.length, 3);
        assert.deepStrictEqual(cancelResult.result.cancelled.map(item => item.method), [
            'playback.insertNext',
            'playback.playPlaylist',
            'playback.setVolume'
        ]);
        assert.strictEqual(cancelResult.result.cancelled[0].trackCount, 1);
        assert.strictEqual(cancelResult.result.cancelled[1].queueMode, 'replace');
        assert.strictEqual(cancelResult.result.cancelled[1].mode, 'radio');
        assert.strictEqual(cancelResult.result.cancelled[1].trackCount, 2);
        assert.strictEqual(cancelResult.result.cancelled[1].operationId, 'op-cancel-1');
        assert.strictEqual(cancelResult.result.cancelled[2].volume, 0.2);

        const [insertResult, radioResult, volumeResult] = await Promise.all([
            withTimeout(insertPromise, 500, 'cancelled insert'),
            withTimeout(radioPromise, 500, 'cancelled playlist'),
            withTimeout(volumePromise, 500, 'cancelled volume')
        ]);
        for (const result of [insertResult, radioResult, volumeResult]) {
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.error.code, 'CANCELLED');
            assert.strictEqual(result.error.details.reason, 'cancelled');
        }
        assert.strictEqual(radioResult.error.details.operationId, 'op-cancel-1');

        // 被取消的 playlist_play 应有 cancelled operation 记录
        const operation = await send('playback.getOperation', {operationId: 'op-cancel-1'});
        assert.strictEqual(operation.ok, true, JSON.stringify(operation));
        assert.strictEqual(operation.result.status, 'cancelled');
        assert.strictEqual(operation.result.error.code, 'CANCELLED');
        assert.strictEqual(typeof operation.result.finishedAt, 'number');
        assert.ok(operation.result.state && operation.result.state.revision >= 1);

        // 无待取消项：返回 0，不报错
        const empty = await send('playback.cancelPending', {});
        assert.deepStrictEqual(empty, {id: empty.id, ok: true, result: {cancelledCount: 0, cancelled: []}});

        // 正在执行的 pause 不受影响
        assert.strictEqual(env.callLog.filter(item => item === 'pause').length, 1);
        pauseGate.resolve();
        const pauseResult = await withTimeout(pausePromise, 1000, 'active pause');
        assert.strictEqual(pauseResult.ok, true, JSON.stringify(pauseResult));
        assert.strictEqual(pauseResult.result.isPlaying, false);
        assert.ok(!env.callLog.includes('insertTracksAfterCurrent'), '被取消的 insertNext 不得执行');
        assert.ok(!env.callLog.includes('setVolume'), '被取消的 setVolume 不得执行');
    });

    // =====================================================================
    await test('A5 电台：playlist_play(radio) 等待中被 playback_pause 取代 → 旧命令 CANCELLED/记录 cancelled、旧重排失效、最终暂停', async () => {
        setup();
        const tracks = [makeTrack('r1'), makeTrack('r2')];
        const radioPromise = send('playback.playPlaylist', {
            tracks,
            startIndex: 0,
            mode: 'radio',
            queueMode: 'replace',
            operationId: 'op-radio-pause'
        });
        await waitUntil(() => env.radio.isInFlight() && env.callLog.includes('setPlayMode:radio'), 1000, 'radio in flight');

        const pausePromise = send('playback.pause', {});
        const radioResult = await withTimeout(radioPromise, 1000, 'superseded radio playlist_play');
        assert.strictEqual(radioResult.ok, false, JSON.stringify(radioResult));
        assert.strictEqual(radioResult.error.code, 'CANCELLED');
        assert.strictEqual(radioResult.error.details.reason, 'superseded');
        assert.strictEqual(radioResult.error.details.phase, 'radio-reorder');
        assert.strictEqual(radioResult.error.details.operationId, 'op-radio-pause');
        assert.ok(radioResult.error.details.state);

        const pauseResult = await withTimeout(pausePromise, 1000, 'pause after supersede');
        assert.strictEqual(pauseResult.ok, true, JSON.stringify(pauseResult));
        assert.strictEqual(pauseResult.result.isPlaying, false);
        assert.strictEqual(env.state.isPlaying, false);

        const operation = await send('playback.getOperation', {operationId: 'op-radio-pause'});
        assert.strictEqual(operation.ok, true, JSON.stringify(operation));
        assert.strictEqual(operation.result.status, 'cancelled');
        assert.strictEqual(operation.result.error.code, 'CANCELLED');
        assert.strictEqual(operation.result.error.details.reason, 'superseded');
        assert.strictEqual(typeof operation.result.finishedAt, 'number');

        const setPlaylistCallsBefore = env.callLog.filter(item => item.startsWith('setPlaylist:')).length;
        assert.ok(env.radioInvalidateCalls >= 1, 'pause/新意图必须调用 invalidateRadioReorders');
        // 旧电台重排稍后算完：不得覆盖当前队列/状态
        env.radioGate.resolve();
        await sleep(30);
        assert.strictEqual(env.state.isPlaying, false, '旧重排完成后仍应保持暂停');
        assert.deepStrictEqual(env.state.playlist.map(track => track.fileId), ['id-r1', 'id-r2'],
            '旧重排不得覆盖当前队列顺序');
        assert.strictEqual(env.callLog.filter(item => item.startsWith('setPlaylist:')).length, setPlaylistCallsBefore,
            '失效的旧重排不应再次 setPlaylist');
    });

    await test('A5 电台：新 playlist_play(replace/非 radio) 使旧 radio 重排失效并取消旧操作；默认行为不变', async () => {
        setup();
        const radioPromise = send('playback.playPlaylist', {
            tracks: [makeTrack('r1'), makeTrack('r2')],
            startIndex: 0,
            mode: 'radio',
            queueMode: 'replace',
            operationId: 'op-radio-old'
        });
        await waitUntil(() => env.radio.isInFlight() && env.callLog.includes('setPlayMode:radio'), 1000, 'radio in flight');

        const newTracks = [makeTrack('n1'), makeTrack('n2')];
        const newPromise = send('playback.playPlaylist', {
            tracks: newTracks,
            startIndex: 1,
            mode: 'sequence',
            queueMode: 'replace',
            operationId: 'op-new-sequence'
        });

        const oldResult = await withTimeout(radioPromise, 1000, 'old radio superseded');
        assert.strictEqual(oldResult.ok, false, JSON.stringify(oldResult));
        assert.strictEqual(oldResult.error.code, 'CANCELLED');
        assert.strictEqual(oldResult.error.details.reason, 'superseded');
        assert.strictEqual(oldResult.error.details.operationId, 'op-radio-old');

        const newResult = await withTimeout(newPromise, 1500, 'new non-radio playlist_play');
        assert.strictEqual(newResult.ok, true, JSON.stringify(newResult));
        assert.strictEqual(newResult.result.queueMode, 'replace');
        assert.strictEqual(newResult.result.operationId, 'op-new-sequence');
        assert.strictEqual(newResult.result.radio, undefined, '非 radio 默认行为不返回 radio 字段');
        assert.strictEqual(newResult.result.state.mode, 'sequence');
        assert.strictEqual(newResult.result.state.current.title, 'Title n2');
        assert.strictEqual(newResult.result.state.currentIndex, 1);
        assert.strictEqual(newResult.result.state.queueLength, 2);

        const oldOp = await send('playback.getOperation', {operationId: 'op-radio-old'});
        assert.strictEqual(oldOp.ok, true);
        assert.strictEqual(oldOp.result.status, 'cancelled');
        assert.strictEqual(oldOp.result.error.code, 'CANCELLED');
        const newOp = await send('playback.getOperation', {operationId: 'op-new-sequence'});
        assert.strictEqual(newOp.ok, true);
        assert.strictEqual(newOp.result.status, 'completed');

        env.radioGate.resolve();
        await sleep(30);
        assert.deepStrictEqual(env.state.playlist.map(track => track.fileId), ['id-n1', 'id-n2'],
            '旧 radio 重排完成后不得覆盖新队列');
        assert.strictEqual(env.state.playMode, 'sequence');
    });

    await test('A5 电台：新的 playlist_play(radio) 使旧 radio 重排失效并自行完成', async () => {
        setup();
        const first = send('playback.playPlaylist', {
            tracks: [makeTrack('old1'), makeTrack('old2')],
            startIndex: 0,
            mode: 'radio',
            queueMode: 'replace',
            operationId: 'op-radio-1'
        });
        await waitUntil(() => env.radio.isInFlight() && env.callLog.includes('setPlayMode:radio'), 1000, 'first radio in flight');
        const second = send('playback.playPlaylist', {
            tracks: [makeTrack('new1'), makeTrack('new2')],
            startIndex: 0,
            mode: 'radio',
            explore: 0.8,
            queueMode: 'replace',
            operationId: 'op-radio-2'
        });
        const oldResult = await withTimeout(first, 1000, 'first radio superseded');
        assert.strictEqual(oldResult.ok, false, JSON.stringify(oldResult));
        assert.strictEqual(oldResult.error.code, 'CANCELLED');

        await waitUntil(() => env.radioStartCount === 2 && env.radio.isInFlight(), 1000, 'second radio in flight');
        env.radioGate.resolve();
        const secondResult = await withTimeout(second, 1500, 'second radio completes');
        assert.strictEqual(secondResult.ok, true, JSON.stringify(secondResult));
        assert.strictEqual(secondResult.result.radio.applied, true);
        assert.strictEqual(secondResult.result.radio.explore, 0.8);
        const latestState = await send('playback.getState', {includeQueue: true, queueLimit: 10});
        assert.deepStrictEqual(latestState.result.queue.map(track => track.fileId), ['id-new2', 'id-new1'],
            '最终队列来自最新一次电台重排');
        const oldOp = await send('playback.getOperation', {operationId: 'op-radio-1'});
        assert.strictEqual(oldOp.result.status, 'cancelled');
        const newOp = await send('playback.getOperation', {operationId: 'op-radio-2'});
        assert.strictEqual(newOp.result.status, 'completed');
        assert.strictEqual(newOp.result.radio.applied, true);
    });

    // =====================================================================
    await test('A6 wait_for_change：立即命中/超时/忽略 position tick/事件唤醒/多等待者/不丢事件/自动切歌', async () => {
        setup({isPlaying: false, playlist: [makeTrack('a'), makeTrack('b')], currentTrack: makeTrack('a'), currentIndex: 0});

        const initial = await send('playback.getState', {});
        assert.strictEqual(initial.ok, true);
        assert.strictEqual(initial.result.revision, 1);

        // revision > sinceRevision：立即返回 changed:true
        const immediate = await withTimeout(send('playback.waitForChange', {sinceRevision: 0, timeoutMs: 25000}), 300, 'immediate changed');
        assert.strictEqual(immediate.ok, true, JSON.stringify(immediate));
        assert.strictEqual(immediate.result.changed, true);
        assert.strictEqual(immediate.result.revision, 1);
        assert.strictEqual(immediate.result.state.revision, 1);
        assert.strictEqual(immediate.result.state.current.title, 'Title a');
        assert.strictEqual(immediate.result.state.queue, undefined, 'wait 的 state 为轻量摘要，不带 queue');

        // timeoutMs=0：未变化立即 changed:false
        const zero = await withTimeout(send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 0}), 300, 'zero timeout');
        assert.strictEqual(zero.result.changed, false);
        assert.strictEqual(zero.result.revision, 1);
        assert.strictEqual(zero.result.state.revision, 1);

        // position tick 不递增 revision、不唤醒等待者
        emitState({position: 42}, {type: 'positionChanged', payload: 42});
        const afterPosition = await send('playback.getState', {});
        assert.strictEqual(afterPosition.result.revision, 1, 'positionChanged 不递增 revision');
        const positionTimeout = await withTimeout(send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 30}), 500, 'position tick timeout');
        assert.strictEqual(positionTimeout.result.changed, false);
        assert.strictEqual(positionTimeout.result.revision, 1);

        // 两个等待者被切歌同时唤醒
        const waitA = send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 2000});
        const waitB = send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 2000});
        emitState({currentTrack: makeTrack('b'), currentIndex: 1}, {type: 'trackChanged', payload: makeTrack('b')});
        const [a, b] = await Promise.all([withTimeout(waitA, 500, 'waitA'), withTimeout(waitB, 500, 'waitB')]);
        for (const result of [a, b]) {
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            assert.strictEqual(result.result.changed, true);
            assert.strictEqual(result.result.revision, 2);
            assert.strictEqual(result.result.state.current.title, 'Title b');
            assert.strictEqual(result.result.state.revision, 2);
        }

        // 连续调用不丢事件：变化发生在两次调用之间，以 sinceRevision 比较立即命中
        const volumeResult = await send('playback.setVolume', {volume: 0.5});
        assert.strictEqual(volumeResult.ok, true, JSON.stringify(volumeResult));
        const getAfterVolume = await send('playback.getState', {});
        assert.strictEqual(getAfterVolume.result.revision, 3);
        const catchUp = await withTimeout(send('playback.waitForChange', {sinceRevision: 2, timeoutMs: 0}), 300, 'catch up');
        assert.strictEqual(catchUp.result.changed, true);
        assert.strictEqual(catchUp.result.revision, 3);
        assert.strictEqual(catchUp.result.state.volume, 0.5);

        // 暂停命令唤醒等待者，返回暂停后的新状态
        const playResult = await send('playback.play', {});
        assert.strictEqual(playResult.ok, true, JSON.stringify(playResult));
        assert.strictEqual(playResult.result.isPlaying, true);
        const beforePause = (await send('playback.getState', {})).result.revision;
        const waitPause = send('playback.waitForChange', {sinceRevision: beforePause, timeoutMs: 2000});
        const pausePromise = send('playback.pause', {});
        const paused = await withTimeout(waitPause, 500, 'wake on pause');
        assert.strictEqual(paused.ok, true, JSON.stringify(paused));
        assert.strictEqual(paused.result.changed, true);
        assert.strictEqual(paused.result.state.isPlaying, false);
        assert.ok(paused.result.revision > beforePause);
        assert.strictEqual((await pausePromise).ok, true);

        // 播放唤醒
        const beforePlay = paused.result.revision;
        const waitPlay = send('playback.waitForChange', {sinceRevision: beforePlay, timeoutMs: 2000});
        const playPromise = send('playback.play', {});
        const played = await withTimeout(waitPlay, 500, 'wake on play');
        assert.strictEqual(played.result.changed, true);
        assert.strictEqual(played.result.state.isPlaying, true);
        assert.strictEqual((await playPromise).ok, true);

        // 播完自动切歌（引擎事件 → store 的 currentTrack/currentIndex 变化）唤醒
        const revBeforeAuto = (await send('playback.getState', {})).result.revision;
        const waitAuto = send('playback.waitForChange', {sinceRevision: revBeforeAuto, timeoutMs: 2000});
        emitState({currentTrack: makeTrack('a'), currentIndex: 0}, {type: 'trackChanged', payload: makeTrack('a')});
        const autoResult = await withTimeout(waitAuto, 500, 'wake on auto-next');
        assert.strictEqual(autoResult.result.changed, true);
        assert.strictEqual(autoResult.result.state.current.title, 'Title a');
        assert.ok(autoResult.result.revision > revBeforeAuto);

        // 队列变化 / 模式变化递增 revision 并唤醒
        const revBeforeQueue = autoResult.result.revision;
        const waitQueue = send('playback.waitForChange', {sinceRevision: revBeforeQueue, timeoutMs: 2000});
        const newQueue = [...env.state.playlist];
        emitState({playlist: newQueue}, {type: 'playlistChanged', payload: newQueue});
        const queueResult = await withTimeout(waitQueue, 500, 'wake on queue change');
        assert.strictEqual(queueResult.result.changed, true);
        assert.ok(queueResult.result.revision > revBeforeQueue);

        const revBeforeMode = queueResult.result.revision;
        const waitMode = send('playback.waitForChange', {sinceRevision: revBeforeMode, timeoutMs: 2000});
        emitState({playMode: 'shuffle'}, {type: 'playModeChanged', payload: 'shuffle'});
        const modeResult = await withTimeout(waitMode, 500, 'wake on mode change');
        assert.strictEqual(modeResult.result.changed, true);
        assert.strictEqual(modeResult.result.state.mode, 'shuffle');
        assert.ok(modeResult.result.revision > revBeforeMode);
    });

    await test('A6 wait_for_change：无人操作时等待到 timeout 返回 changed:false（耗时符合 timeoutMs）', async () => {
        setup();
        const startedAt = Date.now();
        const result = await withTimeout(send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 80}), 1000, 'timeout wait');
        const elapsed = Date.now() - startedAt;
        assert.strictEqual(result.ok, true, JSON.stringify(result));
        assert.strictEqual(result.result.changed, false);
        assert.strictEqual(result.result.revision, 1);
        assert.strictEqual(result.result.state.revision, 1);
        assert.ok(elapsed >= 60, `应等待约 80ms，实际 ${elapsed}ms`);
        assert.ok(elapsed < 500, `不应悬挂，实际 ${elapsed}ms`);
    });

    await test('A6 wait_for_change：非法参数返回 INVALID_ARGUMENT（不进入等待）', async () => {
        setup();
        const invalidCases = [
            [{}, 'missing sinceRevision'],
            [{sinceRevision: -1}, 'negative sinceRevision'],
            [{sinceRevision: 1.5}, 'fractional sinceRevision'],
            [{sinceRevision: '1'}, 'string sinceRevision'],
            [{sinceRevision: null}, 'null sinceRevision'],
            [{sinceRevision: 1, timeoutMs: -1}, 'negative timeoutMs'],
            [{sinceRevision: 1, timeoutMs: 25001}, 'timeoutMs > 25000'],
            [{sinceRevision: 1, timeoutMs: 1.5}, 'fractional timeoutMs'],
            [{sinceRevision: 1, timeoutMs: '100'}, 'string timeoutMs'],
            [{sinceRevision: 1, timeoutMs: null}, 'null timeoutMs']
        ];
        for (const [args, label] of invalidCases) {
            const result = await withTimeout(send('playback.waitForChange', args), 300, label);
            assert.strictEqual(result.ok, false, `${label} should fail`);
            assert.strictEqual(result.error.code, 'INVALID_ARGUMENT', `${label}: ${JSON.stringify(result)}`);
        }
        // 边界值合法：timeoutMs=25000 但 sinceRevision 已命中 → 立即返回，不需要真的等 25s
        const boundary = await withTimeout(send('playback.waitForChange', {sinceRevision: 0, timeoutMs: 25000}), 300, 'max timeout boundary');
        assert.strictEqual(boundary.ok, true, JSON.stringify(boundary));
        assert.strictEqual(boundary.result.changed, true);
    });

    await test('A6 wait_for_change：stop() 立即以 RENDERER_UNAVAILABLE 拒绝等待者、清理定时器/订阅，不悬挂', async () => {
        setup();
        const pendingWait = send('playback.waitForChange', {sinceRevision: 1, timeoutMs: 5000});
        await sleep(15);
        assert.strictEqual(env.listeners.size, 1, 'tracker 正在监听 store');
        env.service.stop();
        const result = await withTimeout(pendingWait, 500, 'wait rejected on stop');
        assert.strictEqual(result.ok, false, JSON.stringify(result));
        assert.strictEqual(result.error.code, 'RENDERER_UNAVAILABLE');
        assert.strictEqual(result.error.details.phase, 'wait-for-change');
        assert.strictEqual(env.listeners.size, 0, 'stop 后必须取消 store 订阅');
        // 重复 stop 幂等且不抛错
        env.service.stop();
        assert.strictEqual(env.listeners.size, 0);
        env.service = null;
    });

    // 收尾：释放可能未完成的假电台任务
    if (env.radioGate) env.radioGate.resolve();
    if (env.service) env.service.stop();
    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
