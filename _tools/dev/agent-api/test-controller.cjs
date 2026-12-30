'use strict';

/**
 * AgentApiController 组装/生命周期测试（P0 合并版；stub electron + 真实 AgentBridge / ToolRegistry / AgentAuditLogger）。
 * 覆盖：29 工具注册（control 26 / admin 29）、v2 视图（controlToken/adminToken/auditFile）、EADDRINUSE 回退、scope 拒绝/可见性、
 * playlist_play queueMode/operationId/TIMEOUT、新工具 IPC/桥命令（含 A5 cancel_pending / A6 wait_for_change 桥超时）、幂等、beforeCall 摘要、审计写入/读取、
 * 双令牌分别轮换、updateSettings 停用/启用/改端口、stop/unregister。
 * 依赖：先由 run-tests.cjs 编译主进程到 temp/agent-api-p0-wd/build（或设置 AGENT_API_BUILD_DIR）。
 * 运行：node _tools/dev/agent-api/test-controller.cjs
 */

const assert = require('assert');
const {EventEmitter} = require('events');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const path = require('path');
const {WORK_DIR, agentModule} = require(path.join(__dirname, '_paths.cjs'));
const {APP_VERSION} = require(path.join(__dirname, 'fake-tools.cjs'));

const fakeIpc = new EventEmitter();
const ipcHandlers = new Map();
fakeIpc.handle = (channel, handler) => {
    ipcHandlers.set(channel, handler);
};
fakeIpc.removeHandler = channel => {
    ipcHandlers.delete(channel);
};
const fakeApp = new EventEmitter();
const fakeElectron = {
    app: fakeApp,
    ipcMain: fakeIpc,
    BrowserWindow: class {},
    shell: {},
    dialog: {},
    screen: {},
    Tray: class {},
    Menu: {},
    nativeImage: {},
    protocol: {registerSchemesAsPrivileged() {}},
    safeStorage: {}
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
};

const {AgentApiController} = agentModule('AgentApiController');
const {AgentBridge} = agentModule('AgentBridge');
const {AGENT_API_INFO_FILE} = agentModule('AgentDiscovery');
const {TOOL_DEFINITIONS, ToolError} = agentModule('ToolRegistry');

const CONTROL = 'c'.repeat(43);
const ADMIN = 'a'.repeat(43);
const ADMIN_ONLY = ['analysis_run', 'library_add_folder', 'library_add_tracks'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 5).join('\n      ') : error}`);
    }
}

function listenOnRandomPort(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}

function closeServer(server) {
    return new Promise(resolve => server.close(() => resolve()));
}

function makeState(overrides = {}) {
    return {
        isPlaying: true,
        current: {fileId: 'cur-id', filePath: 'C:\\Music\\Song.mp3', fileName: 'Song.mp3', title: 'Song', artist: 'Artist', album: 'Album', duration: 100},
        currentIndex: 1,
        queueLength: 3,
        position: 10,
        duration: 100,
        volume: 0.5,
        mode: 'sequence',
        ...overrides
    };
}

function makeTrack(ref) {
    return {
        fileId: `id-${ref}`,
        filePath: `C:\\Music\\${ref}.mp3`,
        fileName: `${ref}.mp3`,
        title: `Title ${ref}`,
        artist: 'Artist',
        album: 'Album',
        duration: 200,
        year: 2024,
        genre: 'Pop'
    };
}

async function request(port, method, pathname, {token, headers = {}, body} = {}) {
    const h = {...headers};
    if (token !== null) h.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
        payload = JSON.stringify(body);
        h['Content-Type'] = 'application/json';
    }
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {method, headers: h, body: payload});
    const text = await response.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }
    return {status: response.status, headers: response.headers, text, json};
}

async function expectConnectionRefused(port) {
    let refused = false;
    try {
        await request(port, 'GET', '/api/v1/system', {token: CONTROL});
    } catch {
        refused = true;
    }
    assert.strictEqual(refused, true, `port ${port} should be closed`);
}

async function mcp(port, token, message, sessionId) {
    const headers = {};
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    return request(port, 'POST', '/mcp', {token, headers, body: message});
}

async function mcpToolNames(port, token) {
    const init = await mcp(port, token, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'p0-controller-test', version: '1'}}
    });
    assert.strictEqual(init.status, 200, init.text);
    const sessionId = init.headers.get('mcp-session-id');
    const list = await mcp(port, token, {jsonrpc: '2.0', id: 2, method: 'tools/list'}, sessionId);
    assert.strictEqual(list.status, 200, list.text);
    return list.json.result.tools.map(tool => tool.name);
}

(async () => {
    const tmpRoot = path.join(WORK_DIR, 'tmp-controller');
    fs.rmSync(tmpRoot, {recursive: true, force: true});
    fs.mkdirSync(tmpRoot, {recursive: true});
    const userDataDir = path.join(tmpRoot, 'userData');
    fs.mkdirSync(userDataDir, {recursive: true});

    // 占住一个端口，启动时应 EADDRINUSE 并回退 listen(0)
    const blocker = http.createServer();
    const blockedPort = await listenOnRandomPort(blocker);
    fs.writeFileSync(path.join(userDataDir, 'agent-api-settings.json'), JSON.stringify({
        version: 2,
        enabled: true,
        port: blockedPort,
        tokens: {control: CONTROL, admin: ADMIN},
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z'
    }, null, 2), 'utf8');

    const capturedRequests = [];
    const defaultState = makeState();
    let stateOverride = null;
    const fakeWebContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        isLoading: () => false,
        send(channel, payload) {
            if (channel !== 'agent:request') return;
            capturedRequests.push({method: payload.method, params: payload.params});
            const respond = (outcome) => {
                setImmediate(() => {
                    if (outcome && outcome.__error) {
                        fakeIpc.emit('agent:response', {sender: fakeWebContents}, {
                            id: payload.id, ok: false, error: outcome.__error
                        });
                    } else {
                        fakeIpc.emit('agent:response', {sender: fakeWebContents}, {
                            id: payload.id, ok: true, result: outcome
                        });
                    }
                });
            };
            const {method, params} = payload;
            if (method === 'playback.getState') {
                respond(stateOverride ?? defaultState);
                return;
            }
            if (method === 'playback.playPlaylist') {
                if (Array.isArray(params.tracks) && params.tracks[0] && params.tracks[0].fileId === 'timeout') {
                    respond({__error: {code: 'TIMEOUT', message: 'radio reorder timeout', details: {state: makeState(), started: true}}});
                    return;
                }
                respond({
                    state: makeState(),
                    queueMode: params.queueMode,
                    operationId: params.operationId,
                    ...(params.mode === 'radio' ? {radio: {applied: true, explore: params.explore, poolCount: 3, chainCount: 2}} : {})
                });
                return;
            }
            if (method === 'playback.playTrack') {
                respond(makeState({isPlaying: true, queueLength: 4}));
                return;
            }
            if (method === 'playback.insertNext') {
                respond({state: makeState({queueLength: 5}), inserted: params.tracks.length});
                return;
            }
            if (method === 'playback.pause') {
                respond(makeState({isPlaying: false}));
                return;
            }
            if (method === 'playback.play') {
                respond(makeState({isPlaying: true}));
                return;
            }
            if (method === 'playback.setMode') {
                respond({state: makeState({mode: params.mode}), ...(params.mode === 'radio' ? {radio: {applied: true}} : {})});
                return;
            }
            if (method === 'playback.getOperation') {
                respond({operationId: params.operationId, status: 'completed', method: 'playback.playPlaylist', state: makeState()});
                return;
            }
            if (method === 'playback.cancelPending') {
                respond({cancelledCount: 1, cancelled: [{method: 'playback.pause'}]});
                return;
            }
            if (method === 'playback.waitForChange') {
                const revision = 3;
                respond({
                    changed: params.sinceRevision < revision,
                    revision,
                    state: {...makeState(), revision}
                });
                return;
            }
            if (method === 'playback.jumpTo' || method === 'playback.removeFromQueue') {
                respond({state: makeState(), echo: params});
                return;
            }
            respond({state: makeState(), echo: params});
        }
    });
    const fakeWindow = Object.assign(new EventEmitter(), {
        webContents: fakeWebContents,
        isDestroyed: () => false,
        isMinimized: () => false,
        isVisible: () => true,
        show() {},
        focus() {},
        restore() {}
    });
    const fakeWindowManager = {getMainWindow: () => fakeWindow};

    const controller = new AgentApiController({
        userDataDir,
        appVersion: APP_VERSION,
        windowManager: fakeWindowManager,
        libraryCacheManager: {},
        similarity: {},
        libraryController: {},
        settingsController: {},
        analysisController: {}
    });
    controller.register();
    fakeIpc.emit('agent:ready', {sender: fakeWebContents});

    // 替身：只替换曲目解析（W2 解析器），其余注册/校验/分发/幂等/审计全部走真实实现
    const libraryService = controller.libraryService;
    libraryService.resolvePlaylistForPlay = async (input) => {
        if (input.playlist !== undefined) {
            return {tracks: [makeTrack('p1'), makeTrack('p2')], missingTrackIds: ['gone1']};
        }
        const refs = input.tracks || [];
        if (refs.includes('missing-ref')) {
            throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: ['missing-ref']});
        }
        return {
            tracks: refs.map(ref => ref === 'timeout' ? {...makeTrack('timeout'), fileId: 'timeout'} : makeTrack(ref)),
            missingTrackIds: []
        };
    };
    const registry = controller.registry;
    const auditFile = controller.auditLogger.filePath;

    async function invokeIpc(channel, ...args) {
        const handler = ipcHandlers.get(channel);
        assert.ok(handler, `IPC handler ${channel} should be registered`);
        return handler({sender: null}, ...args);
    }

    async function callTool(name, args, scope = 'control') {
        return registry.call(name, args, {scope});
    }

    function lastRequest(method) {
        for (let i = capturedRequests.length - 1; i >= 0; i -= 1) {
            if (capturedRequests[i].method === method) return capturedRequests[i];
        }
        return null;
    }

    function countRequests(method) {
        return capturedRequests.filter(item => item.method === method).length;
    }

    let actualPort = null;
    let rotatedControlToken = null;
    let rotatedAdminToken = null;

    try {
        await test('controller: register() exposes 4 IPC handlers and registers all 29 tools', () => {
            for (const channel of ['agentApi:getSettings', 'agentApi:updateSettings', 'agentApi:rotateToken', 'agentApi:getAudit']) {
                assert.ok(ipcHandlers.has(channel), channel);
            }
            assert.ok(fakeApp.listenerCount('browser-window-created') >= 1, 'bridge window hook registered');
            assert.strictEqual(registry.list().length, 29);
            assert.strictEqual(registry.list('control').length, 26);
            for (const definition of TOOL_DEFINITIONS) {
                assert.ok(registry.has(definition.name), `tool ${definition.name} must be registered`);
            }
        });

        await test('controller: start() falls back on EADDRINUSE; v2 view has two tokens + auditFile, no legacy token; discovery written', async () => {
            await controller.start();
            const view = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(view.enabled, true);
            assert.strictEqual(view.port, blockedPort);
            assert.strictEqual(view.running, true, JSON.stringify(view));
            assert.ok(view.actualPort > 0);
            assert.notStrictEqual(view.actualPort, blockedPort);
            assert.strictEqual(view.mcpUrl, `http://127.0.0.1:${view.actualPort}/mcp`);
            assert.strictEqual(view.restBase, `http://127.0.0.1:${view.actualPort}/api/v1`);
            assert.strictEqual(view.controlToken, CONTROL);
            assert.strictEqual(view.adminToken, ADMIN);
            assert.strictEqual(view.auditFile, auditFile);
            assert.ok(view.auditFile.endsWith('agent-audit.jsonl'));
            assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'token'), false);
            assert.strictEqual(view.error, undefined);
            actualPort = view.actualPort;
            const discoveryPath = path.join(userDataDir, AGENT_API_INFO_FILE);
            assert.ok(fs.existsSync(discoveryPath));
            const discovery = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
            assert.strictEqual(discovery.port, actualPort);
            assert.strictEqual(discovery.pid, process.pid);
            assert.strictEqual(discovery.host, '127.0.0.1');
            assert.strictEqual(discovery.mcpUrl, view.mcpUrl);
            assert.strictEqual(discovery.restBase, view.restBase);
            assert.strictEqual(discovery.token, undefined);
            assert.ok(!/token/i.test(fs.readFileSync(discoveryPath, 'utf8')), 'discovery file must not contain token');
        });

        await test('controller: live HTTP scope — control sees 26 tools, admin 29; control admin-only REST is 403', async () => {
            const controlTools = await mcpToolNames(actualPort, CONTROL);
            assert.strictEqual(controlTools.length, 26);
            for (const adminTool of ADMIN_ONLY) assert.ok(!controlTools.includes(adminTool));
            const adminTools = await mcpToolNames(actualPort, ADMIN);
            assert.strictEqual(adminTools.length, 29);

            const denied = await request(actualPort, 'POST', '/api/v1/analysis/run', {token: CONTROL, body: {}});
            assert.strictEqual(denied.status, 403, denied.text);
            assert.strictEqual(denied.json.error.code, 'FORBIDDEN');
            const adminAttempt = await request(actualPort, 'POST', '/api/v1/analysis/run', {token: ADMIN, body: {}});
            assert.notStrictEqual(adminAttempt.status, 403, adminAttempt.text);
            const sys = await request(actualPort, 'GET', '/api/v1/system', {token: CONTROL});
            assert.strictEqual(sys.status, 200, sys.text);
            assert.strictEqual(sys.json.data.version, APP_VERSION);
            assert.strictEqual(sys.json.data.port, actualPort);
            assert.strictEqual(sys.json.data.running, true);
            const bad = await request(actualPort, 'GET', '/api/v1/system', {token: 'wrong'});
            assert.strictEqual(bad.status, 401);

            // P1 job 工具：control 令牌可用（未知任务 → 404 NOT_FOUND）
            const jobStatus = await request(actualPort, 'GET', '/api/v1/jobs/status?jobId=nope', {token: CONTROL});
            assert.strictEqual(jobStatus.status, 404, jobStatus.text);
            assert.strictEqual(jobStatus.json.error.code, 'NOT_FOUND');
            const jobCancel = await request(actualPort, 'POST', '/api/v1/jobs/cancel', {
                token: CONTROL, body: {jobId: 'nope'}
            });
            assert.strictEqual(jobCancel.status, 404, jobCancel.text);
            assert.strictEqual(jobCancel.json.error.code, 'NOT_FOUND');

            // 真实 HTTP 入口的 playlist_play 入参校验（XOR playlist/tracks，对象形状）
            const both = await request(actualPort, 'POST', '/api/v1/player/playlist', {
                token: CONTROL, body: {tracks: ['a'], playlist: 'x'}
            });
            assert.strictEqual(both.status, 400, both.text);
            assert.strictEqual(both.json.error.code, 'INVALID_ARGUMENT');
            const neither = await request(actualPort, 'POST', '/api/v1/player/playlist', {token: CONTROL, body: {}});
            assert.strictEqual(neither.status, 400);
            assert.strictEqual(neither.json.error.code, 'INVALID_ARGUMENT');
            const bothKeys = await request(actualPort, 'POST', '/api/v1/player/playlist', {
                token: CONTROL, body: {playlist: {id: 'x', name: 'y'}}
            });
            assert.strictEqual(bothKeys.status, 400);
            assert.strictEqual(bothKeys.json.error.code, 'INVALID_ARGUMENT');
        });

        await test('playlist_play: replace passes params with operationId/queueMode/explore/persistExplore and before state', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playlist_play', {
                tracks: ['ref1', 'ref2'],
                mode: 'radio',
                explore: 0.6,
                persistExplore: false,
                start: 'c:/music/ref2.mp3'
            });
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            const data = result.data;
            assert.match(data.operationId, UUID_RE);
            assert.strictEqual(data.queueMode, 'replace');
            assert.strictEqual(data.radio.applied, true);
            const playCall = lastRequest('playback.playPlaylist');
            assert.ok(playCall);
            assert.strictEqual(playCall.params.startIndex, 1);
            assert.strictEqual(playCall.params.mode, 'radio');
            assert.strictEqual(playCall.params.queueMode, 'replace');
            assert.strictEqual(playCall.params.operationId, data.operationId);
            assert.strictEqual(playCall.params.explore, 0.6);
            assert.strictEqual(playCall.params.persistExplore, false);
            assert.strictEqual(playCall.params.clientRequestId, undefined);
            assert.deepStrictEqual(playCall.params.tracks.map(track => track.fileId), ['id-ref1', 'id-ref2']);

            // beforeCall：先取 playback.getState {upcomingLimit:0}，再发写命令
            const getStateIdx = capturedRequests.findIndex(item => item.method === 'playback.getState');
            const playIdx = capturedRequests.findIndex(item => item.method === 'playback.playPlaylist');
            assert.ok(getStateIdx >= 0 && getStateIdx < playIdx, 'getState must happen before the write');
            assert.deepStrictEqual(capturedRequests[getStateIdx].params, {upcomingLimit: 0});
        });

        await test('playlist_play: append/insertNext forbid mode/start/explore/persistExplore; XOR and schema errors', async () => {
            for (const [args, label] of [
                [{tracks: ['ref1'], queueMode: 'append', mode: 'sequence'}, 'append+mode'],
                [{tracks: ['ref1'], queueMode: 'append', start: 0}, 'append+start'],
                [{tracks: ['ref1'], queueMode: 'insertNext', explore: 0.5}, 'insertNext+explore'],
                [{tracks: ['ref1'], queueMode: 'append', persistExplore: true}, 'append+persistExplore'],
                [{tracks: ['ref1'], playlist: 'MyList'}, 'both playlist and tracks'],
                [{}, 'neither playlist nor tracks'],
                [{tracks: ['ref1'], mode: 'radio', explore: 1.5}, 'explore out of range (schema)']
            ]) {
                const result = await callTool('playlist_play', args);
                assert.strictEqual(result.ok, false, label);
                assert.strictEqual(result.error.code, 'INVALID_ARGUMENT', label);
            }
        });

        await test('playlist_play: append with playlist resolves, sends only tracks/queueMode/operationId, attaches missingTrackIds', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playlist_play', {playlist: 'MyList', queueMode: 'append'});
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            const data = result.data;
            assert.match(data.operationId, UUID_RE);
            assert.strictEqual(data.queueMode, 'append');
            assert.deepStrictEqual(data.missingTrackIds, ['gone1']);
            const playCall = lastRequest('playback.playPlaylist');
            assert.ok(playCall);
            assert.deepStrictEqual(Object.keys(playCall.params).sort(), ['operationId', 'queueMode', 'tracks']);
            assert.strictEqual(playCall.params.queueMode, 'append');
            assert.strictEqual(playCall.params.operationId, data.operationId);
            assert.deepStrictEqual(playCall.params.tracks.map(track => track.fileId), ['id-p1', 'id-p2']);
        });

        await test('playlist_play: insertNext works and still generates operationId + keeps missingTrackIds', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playlist_play', {playlist: {name: 'MyList'}, queueMode: 'insertNext'});
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            const playCall = lastRequest('playback.playPlaylist');
            assert.strictEqual(playCall.params.queueMode, 'insertNext');
            assert.match(result.data.operationId, UUID_RE);
            assert.strictEqual(playCall.params.operationId, result.data.operationId);
            assert.deepStrictEqual(Object.keys(playCall.params).sort(), ['operationId', 'queueMode', 'tracks']);
        });

        await test('playlist_play: replace keeps missingTrackIds, persistExplore=true, default start/mode', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playlist_play', {
                playlist: 'MyList', mode: 'radio', explore: 0.3, persistExplore: true
            });
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            assert.strictEqual(result.data.queueMode, 'replace');
            assert.deepStrictEqual(result.data.missingTrackIds, ['gone1']);
            const playCall = lastRequest('playback.playPlaylist');
            assert.strictEqual(playCall.params.startIndex, 0);
            assert.strictEqual(playCall.params.mode, 'radio');
            assert.strictEqual(playCall.params.explore, 0.3);
            assert.strictEqual(playCall.params.persistExplore, true);
            assert.strictEqual(playCall.params.queueMode, 'replace');
            assert.strictEqual(playCall.params.operationId, result.data.operationId);
        });

        await test('playlist_play: TIMEOUT error details get operationId merged, preserving state/started', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playlist_play', {tracks: ['timeout'], mode: 'radio'});
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.error.code, 'TIMEOUT');
            assert.match(result.error.details.operationId, UUID_RE);
            assert.strictEqual(result.error.details.started, true);
            assert.strictEqual(result.error.details.state.isPlaying, true);
            const audit = await invokeIpc('agentApi:getAudit', 100);
            const timeoutEntry = audit.find(entry => entry.tool === 'playlist_play' && entry.errorCode === 'TIMEOUT');
            assert.ok(timeoutEntry, 'TIMEOUT should be audited');
            assert.strictEqual(timeoutEntry.ok, false);
            assert.strictEqual(timeoutEntry.scope, 'control');
            const expectedOperationId = lastRequest('playback.playPlaylist').params.operationId;
            assert.strictEqual(result.error.details.operationId, expectedOperationId);
        });

        await test('idempotency: same clientRequestId returns cached result (no re-execution), conflict errors, not forwarded', async () => {
            capturedRequests.length = 0;
            const first = await callTool('playlist_play', {
                tracks: ['ref1'], mode: 'sequence', clientRequestId: 'idem-1'
            });
            assert.strictEqual(first.ok, true, JSON.stringify(first));
            assert.match(first.data.operationId, UUID_RE);
            const playCallsAfterFirst = countRequests('playback.playPlaylist');
            assert.strictEqual(playCallsAfterFirst, 1);
            assert.strictEqual(lastRequest('playback.playPlaylist').params.clientRequestId, undefined);

            const replay = await callTool('playlist_play', {
                tracks: ['ref1'], mode: 'sequence', clientRequestId: 'idem-1'
            });
            assert.strictEqual(replay.ok, true);
            assert.strictEqual(replay.data.operationId, first.data.operationId);
            assert.strictEqual(countRequests('playback.playPlaylist'), playCallsAfterFirst, 'replay must not execute handler again');
            const audit = await invokeIpc('agentApi:getAudit', 100);
            const replayed = audit.find(entry => entry.tool === 'playlist_play' && entry.replayed === true);
            assert.ok(replayed, 'replay should be marked in audit');

            const conflict = await callTool('playlist_play', {
                tracks: ['ref1'], mode: 'shuffle', clientRequestId: 'idem-1'
            });
            assert.strictEqual(conflict.ok, false);
            assert.strictEqual(conflict.error.code, 'INVALID_ARGUMENT');
            assert.strictEqual(conflict.error.details.reason, 'IDEMPOTENCY_KEY_CONFLICT');
            assert.strictEqual(countRequests('playback.playPlaylist'), playCallsAfterFirst);
        });

        await test('playback_play_track: resolves track then calls playback.playTrack with insertNext default / replace', async () => {
            capturedRequests.length = 0;
            const result = await callTool('playback_play_track', {track: 'ref1'});
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            assert.strictEqual(result.data.isPlaying, true);
            assert.strictEqual(result.data.state, undefined, 'must return PlaybackState directly');
            let playCall = lastRequest('playback.playTrack');
            assert.deepStrictEqual(playCall.params, {track: makeTrack('ref1'), queueMode: 'insertNext'});

            const replaced = await callTool('playback_play_track', {track: 'ref1', queueMode: 'replace'});
            assert.strictEqual(replaced.ok, true);
            playCall = lastRequest('playback.playTrack');
            assert.strictEqual(playCall.params.queueMode, 'replace');

            const missing = await callTool('playback_play_track', {track: 'missing-ref'});
            assert.strictEqual(missing.ok, false);
            assert.strictEqual(missing.error.code, 'TRACK_NOT_FOUND');
        });

        await test('playback_insert_next: XOR track/tracks, resolves refs and calls playback.insertNext {tracks}', async () => {
            for (const [args, label] of [
                [{}, 'neither'],
                [{track: 'ref1', tracks: ['ref2']}, 'both'],
                [{tracks: []}, 'empty tracks (schema)']
            ]) {
                const result = await callTool('playback_insert_next', args);
                assert.strictEqual(result.ok, false, label);
                assert.strictEqual(result.error.code, 'INVALID_ARGUMENT', label);
            }

            capturedRequests.length = 0;
            const multi = await callTool('playback_insert_next', {tracks: ['ref1', 'ref2']});
            assert.strictEqual(multi.ok, true, JSON.stringify(multi));
            let insertCall = lastRequest('playback.insertNext');
            assert.deepStrictEqual(Object.keys(insertCall.params), ['tracks']);
            assert.deepStrictEqual(insertCall.params.tracks.map(track => track.fileId), ['id-ref1', 'id-ref2']);

            const single = await callTool('playback_insert_next', {track: 'ref1'});
            assert.strictEqual(single.ok, true);
            insertCall = lastRequest('playback.insertNext');
            assert.deepStrictEqual(insertCall.params.tracks.map(track => track.fileId), ['id-ref1']);
        });

        await test('playback_jump_to / remove_from_queue / get_operation: exact bridge methods and params; read tool skips beforeCall', async () => {
            capturedRequests.length = 0;
            const jump = await callTool('playback_jump_to', {target: 2});
            assert.strictEqual(jump.ok, true, JSON.stringify(jump));
            assert.deepStrictEqual(lastRequest('playback.jumpTo').params, {target: 2});

            const remove = await callTool('playback_remove_from_queue', {target: 'id-ref1'});
            assert.strictEqual(remove.ok, true, JSON.stringify(remove));
            assert.deepStrictEqual(lastRequest('playback.removeFromQueue').params, {target: 'id-ref1'});

            capturedRequests.length = 0;
            const operation = await callTool('playback_get_operation', {operationId: 'op-xyz'});
            assert.strictEqual(operation.ok, true, JSON.stringify(operation));
            assert.deepStrictEqual(lastRequest('playback.getOperation').params, {operationId: 'op-xyz'});
            assert.strictEqual(operation.data.status, 'completed');
            assert.strictEqual(operation.data.operationId, 'op-xyz');
            assert.strictEqual(countRequests('playback.getState'), 0, 'read-only tool must not trigger beforeCall');
        });

        await test('playback_jump_to / remove_from_queue / playlist_play start accept contentId (resolved to library filePath)', async () => {
            const CONTENT_REF = `sha256:${'0123456789abcdef'.repeat(4)}`;
            const UNKNOWN_REF = `sha256:${'fedcba9876543210'.repeat(4)}`;
            const originalResolveTrack = libraryService.resolveTrackReference.bind(libraryService);
            let resolvedCalls = 0;
            libraryService.resolveTrackReference = async (ref) => {
                resolvedCalls++;
                return ref === CONTENT_REF ? makeTrack('ref1') : null;
            };
            try {
                capturedRequests.length = 0;
                const jump = await callTool('playback_jump_to', {target: CONTENT_REF});
                assert.strictEqual(jump.ok, true, JSON.stringify(jump));
                assert.deepStrictEqual(lastRequest('playback.jumpTo').params, {target: makeTrack('ref1').filePath});

                const remove = await callTool('playback_remove_from_queue', {target: CONTENT_REF});
                assert.strictEqual(remove.ok, true, JSON.stringify(remove));
                assert.deepStrictEqual(lastRequest('playback.removeFromQueue').params, {target: makeTrack('ref1').filePath});

                // 未命中的 contentId 保留原 target（交由渲染端队列匹配/报 TRACK_NOT_FOUND）
                const unknown = await callTool('playback_jump_to', {target: UNKNOWN_REF});
                assert.strictEqual(unknown.ok, true, JSON.stringify(unknown));
                assert.deepStrictEqual(lastRequest('playback.jumpTo').params, {target: UNKNOWN_REF});

                // playlist_play start：contentId 回曲库解析后在已解析队列中定位（ref1 → index 0）
                const play = await callTool('playlist_play', {tracks: ['ref1', 'ref2'], start: CONTENT_REF});
                assert.strictEqual(play.ok, true, JSON.stringify(play));
                assert.strictEqual(lastRequest('playback.playPlaylist').params.startIndex, 0);
                assert.ok(resolvedCalls >= 4, resolvedCalls);
            } finally {
                libraryService.resolveTrackReference = originalResolveTrack;
            }
        });

        await test('playback_get_state: passes through args to playback.getState unchanged (no clientRequestId)', async () => {
            const result = await callTool('playback_get_state', {includeQueue: false, upcomingLimit: 5});
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            // 读工具不触发 beforeCall
            const stateCalls = capturedRequests.filter(item => item.method === 'playback.getState');
            const last = stateCalls[stateCalls.length - 1];
            assert.deepStrictEqual(last.params, {includeQueue: false, upcomingLimit: 5});
            const withClientId = await callTool('playback_get_state', {upcomingLimit: 2, clientRequestId: 'read-1'});
            assert.strictEqual(withClientId.ok, true);
            const last2 = capturedRequests.filter(item => item.method === 'playback.getState').pop();
            assert.deepStrictEqual(last2.params, {upcomingLimit: 2});
        });

        await test('playback_wait_for_change: bridges playback.waitForChange; default/边界 timeoutMs; bridge timeout = timeoutMs + 5000', async () => {
            const originalRequest = controller.bridge.request.bind(controller.bridge);
            const bridgeCalls = [];
            controller.bridge.request = (method, params, options) => {
                bridgeCalls.push({method, params, options});
                return originalRequest(method, params, options);
            };
            try {
                capturedRequests.length = 0;
                const first = await callTool('playback_wait_for_change', {sinceRevision: 1, timeoutMs: 1200});
                assert.strictEqual(first.ok, true, JSON.stringify(first));
                assert.strictEqual(first.data.changed, true);
                assert.strictEqual(first.data.revision, 3);
                assert.strictEqual(first.data.state.revision, 3);
                let call = bridgeCalls.find(item => item.method === 'playback.waitForChange');
                assert.deepStrictEqual(call.params, {sinceRevision: 1, timeoutMs: 1200});
                assert.strictEqual(call.options.timeoutMs, 6200, 'bridge timeout must exceed wait timeout');
                assert.strictEqual(countRequests('playback.getState'), 0, 'read-only wait must not run beforeCall');

                bridgeCalls.length = 0;
                const defaults = await callTool('playback_wait_for_change', {sinceRevision: 5});
                assert.strictEqual(defaults.ok, true, JSON.stringify(defaults));
                assert.strictEqual(defaults.data.changed, false);
                call = bridgeCalls.find(item => item.method === 'playback.waitForChange');
                assert.deepStrictEqual(call.params, {sinceRevision: 5, timeoutMs: 10000});
                assert.strictEqual(call.options.timeoutMs, 15000);

                bridgeCalls.length = 0;
                const zero = await callTool('playback_wait_for_change', {sinceRevision: 0, timeoutMs: 0});
                assert.strictEqual(zero.ok, true, JSON.stringify(zero));
                call = bridgeCalls.find(item => item.method === 'playback.waitForChange');
                assert.deepStrictEqual(call.params, {sinceRevision: 0, timeoutMs: 0});
                assert.strictEqual(call.options.timeoutMs, 5000);

                bridgeCalls.length = 0;
                const max = await callTool('playback_wait_for_change', {sinceRevision: 2, timeoutMs: 25000});
                assert.strictEqual(max.ok, true, JSON.stringify(max));
                call = bridgeCalls.find(item => item.method === 'playback.waitForChange');
                assert.deepStrictEqual(call.params, {sinceRevision: 2, timeoutMs: 25000});
                assert.strictEqual(call.options.timeoutMs, 30000);

                // 非法参数在 schema / 控制器层即被拒绝，不触发桥请求
                bridgeCalls.length = 0;
                for (const [args, label] of [
                    [{}, 'missing sinceRevision'],
                    [{sinceRevision: -1}, 'negative sinceRevision'],
                    [{sinceRevision: 1.5}, 'fractional sinceRevision'],
                    [{sinceRevision: 1, timeoutMs: -1}, 'negative timeoutMs'],
                    [{sinceRevision: 1, timeoutMs: 25001}, 'timeoutMs too large'],
                    [{sinceRevision: 1, timeoutMs: 1.5}, 'fractional timeoutMs']
                ]) {
                    const bad = await callTool('playback_wait_for_change', args);
                    assert.strictEqual(bad.ok, false, label);
                    assert.strictEqual(bad.error.code, 'INVALID_ARGUMENT', label);
                }
                assert.strictEqual(
                    bridgeCalls.filter(item => item.method === 'playback.waitForChange').length,
                    0,
                    'invalid args must not reach bridge'
                );
            } finally {
                controller.bridge.request = originalRequest;
            }
        });

        await test('playback_cancel_pending: bridges playback.cancelPending with {}; clientRequestId replays without calling bridge', async () => {
            capturedRequests.length = 0;
            const first = await callTool('playback_cancel_pending', {clientRequestId: 'cancel-ctrl-1'});
            assert.strictEqual(first.ok, true, JSON.stringify(first));
            assert.strictEqual(first.data.cancelledCount, 1);
            assert.strictEqual(first.data.cancelled[0].method, 'playback.pause');
            const cancelCall = lastRequest('playback.cancelPending');
            assert.ok(cancelCall);
            assert.deepStrictEqual(cancelCall.params, {});
            assert.strictEqual(countRequests('playback.cancelPending'), 1);

            const replay = await callTool('playback_cancel_pending', {clientRequestId: 'cancel-ctrl-1'});
            assert.strictEqual(replay.ok, true, JSON.stringify(replay));
            assert.deepStrictEqual(replay.data, first.data);
            assert.strictEqual(countRequests('playback.cancelPending'), 1, 'replay must not call bridge again');

            const fresh = await callTool('playback_cancel_pending', {});
            assert.strictEqual(fresh.ok, true, JSON.stringify(fresh));
            assert.strictEqual(countRequests('playback.cancelPending'), 2);
        });

        await test('AgentBridge.request: honors options.timeoutMs and rejects TIMEOUT with method/timeout details', async () => {
            const silentWebContents = Object.assign(new EventEmitter(), {
                isDestroyed: () => false,
                isLoading: () => false,
                send() {
                    // 故意不响应，验证桥按调用方给定的 timeoutMs 超时
                }
            });
            const silentWindow = Object.assign(new EventEmitter(), {
                webContents: silentWebContents,
                isDestroyed: () => false,
                isVisible: () => true,
                show() {},
                focus() {},
                restore() {}
            });
            const bridge = new AgentBridge({getMainWindow: () => silentWindow});
            bridge.register();
            fakeIpc.emit('agent:ready', {sender: silentWebContents});
            try {
                const startedAt = Date.now();
                let caught = null;
                try {
                    await bridge.request('playback.waitForChange', {sinceRevision: 1}, {timeoutMs: 60});
                } catch (error) {
                    caught = error;
                }
                const elapsed = Date.now() - startedAt;
                assert.ok(caught, 'request must reject on timeout');
                assert.strictEqual(caught.code, 'TIMEOUT');
                assert.strictEqual(caught.details.method, 'playback.waitForChange');
                assert.strictEqual(caught.details.timeoutMs, 60);
                assert.ok(elapsed >= 45 && elapsed < 800, `timeout should follow options.timeoutMs, got ${elapsed}ms`);
                // 默认超时值仍为 15000ms（只验证 normalizeTimeout，不实际等待）
                assert.strictEqual(bridge.normalizeTimeout(undefined), 15000);
                assert.strictEqual(bridge.normalizeTimeout(0), 15000);
                assert.strictEqual(bridge.normalizeTimeout(30000), 30000);
            } finally {
                bridge.unregister();
            }
        });

        await test('beforeCall + audit: playback before/after summaries recorded; FORBIDDEN attempt audited; no tokens in file', async () => {
            capturedRequests.length = 0;
            const pause = await callTool('playback_pause', {});
            assert.strictEqual(pause.ok, true, JSON.stringify(pause));
            assert.strictEqual(capturedRequests[0].method, 'playback.getState');
            assert.deepStrictEqual(capturedRequests[0].params, {upcomingLimit: 0});
            assert.strictEqual(capturedRequests[1].method, 'playback.pause');

            const audit = await invokeIpc('agentApi:getAudit', 20);
            assert.ok(Array.isArray(audit));
            const pauseEntry = audit.find(entry => entry.tool === 'playback_pause');
            assert.ok(pauseEntry, 'playback_pause audit entry');
            assert.strictEqual(pauseEntry.scope, 'control');
            assert.strictEqual(pauseEntry.readOnly, false);
            assert.strictEqual(pauseEntry.ok, true);
            assert.deepStrictEqual(pauseEntry.before, {
                isPlaying: true,
                current: 'Song - Artist',
                currentIndex: 1,
                queueLength: 3,
                mode: 'sequence'
            });
            assert.strictEqual(pauseEntry.result.isPlaying, false);
            assert.strictEqual(pauseEntry.result.queueLength, 3);

            const forbidden = await callTool('analysis_run', {}, 'control');
            assert.strictEqual(forbidden.ok, false);
            assert.strictEqual(forbidden.error.code, 'FORBIDDEN');
            const audit2 = await invokeIpc('agentApi:getAudit', 100);
            const forbiddenEntry = audit2.find(entry => entry.tool === 'analysis_run' && entry.errorCode === 'FORBIDDEN');
            assert.ok(forbiddenEntry, 'FORBIDDEN call must be audited');
            assert.strictEqual(forbiddenEntry.scope, 'control');
            assert.strictEqual(forbiddenEntry.ok, false);

            const raw = fs.readFileSync(auditFile, 'utf8');
            assert.ok(raw.trim().length > 0);
            assert.ok(!raw.includes(CONTROL), 'audit file must not contain control token');
            assert.ok(!raw.includes(ADMIN), 'audit file must not contain admin token');
            for (const line of raw.split(/\r?\n/).filter(Boolean)) {
                const entry = JSON.parse(line);
                assert.ok(typeof entry.ts === 'string' && typeof entry.tool === 'string');
            }
        });

        await test('getAudit: default/limit clamping and newest-first order', async () => {
            const all = await invokeIpc('agentApi:getAudit', 100);
            const recent = await invokeIpc('agentApi:getAudit');
            assert.strictEqual(recent.length, Math.min(20, all.length));
            const two = await invokeIpc('agentApi:getAudit', 2);
            assert.strictEqual(two.length, 2);
            const one = await invokeIpc('agentApi:getAudit', 0);
            assert.strictEqual(one.length, 1);
            const neg = await invokeIpc('agentApi:getAudit', -5);
            assert.strictEqual(neg.length, 1);
            const bad = await invokeIpc('agentApi:getAudit', 'not-a-number');
            assert.ok(Array.isArray(bad) && bad.length <= 20);
            const big = await invokeIpc('agentApi:getAudit', 1000);
            assert.ok(big.length <= 100);
            for (let i = 1; i < all.length; i += 1) {
                assert.ok(Date.parse(all[i - 1].ts) >= Date.parse(all[i].ts), 'newest first');
            }
        });

        await test('beforeCall: library_add_folder uses getStats().totalTracks; bridge failure returns undefined without blocking', async () => {
            const originalGetStats = libraryService.getStats.bind(libraryService);
            libraryService.getStats = () => ({totalTracks: 171, analyzedTracks: 160, radio: {ready: false, count: 0}});
            const before = await controller.beforeToolCall({tool: 'library_add_folder', definition: {}, args: {}, scope: 'admin'});
            assert.deepStrictEqual(before, {totalTracks: 171});
            libraryService.getStats = originalGetStats;

            const originalRequest = controller.bridge.request.bind(controller.bridge);
            controller.bridge.request = async () => {
                throw new Error('boom');
            };
            const failed = await controller.beforeToolCall({tool: 'playback_pause', definition: {}, args: {}, scope: 'control'});
            assert.strictEqual(failed, undefined);
            controller.bridge.request = originalRequest;

            const other = await controller.beforeToolCall({tool: 'analysis_run', definition: {}, args: {}, scope: 'admin'});
            assert.strictEqual(other, undefined);
        });

        await test('rotateToken: invalid scope -> error view; control/admin rotate independently and invalidate old tokens live', async () => {
            const invalid = await invokeIpc('agentApi:rotateToken', 'bogus');
            assert.strictEqual(invalid.error, 'Token scope must be control or admin');
            assert.strictEqual(invalid.controlToken, CONTROL);
            assert.strictEqual(invalid.adminToken, ADMIN);
            assert.strictEqual(invalid.running, true);

            const rotatedControl = await invokeIpc('agentApi:rotateToken', 'control');
            assert.match(rotatedControl.controlToken, /^[A-Za-z0-9_-]{43}$/);
            assert.notStrictEqual(rotatedControl.controlToken, CONTROL);
            assert.strictEqual(rotatedControl.adminToken, ADMIN);
            assert.strictEqual(rotatedControl.running, true);
            assert.strictEqual(rotatedControl.actualPort, actualPort);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: CONTROL})).status, 401);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedControl.controlToken})).status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: ADMIN})).status, 200);

            const rotatedAdmin = await invokeIpc('agentApi:rotateToken', {scope: 'admin'});
            assert.match(rotatedAdmin.adminToken, /^[A-Za-z0-9_-]{43}$/);
            assert.notStrictEqual(rotatedAdmin.adminToken, ADMIN);
            assert.strictEqual(rotatedAdmin.controlToken, rotatedControl.controlToken);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: ADMIN})).status, 401);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedAdmin.adminToken})).status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedControl.controlToken})).status, 200);

            assert.strictEqual((await mcpToolNames(actualPort, rotatedAdmin.adminToken)).length, 29);
            assert.strictEqual((await mcpToolNames(actualPort, rotatedControl.controlToken)).length, 26);

            const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'agent-api-settings.json'), 'utf8'));
            assert.strictEqual(persisted.version, 2);
            assert.deepStrictEqual(persisted.tokens, {
                control: rotatedControl.controlToken,
                admin: rotatedAdmin.adminToken
            });
            const view = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(view.controlToken, rotatedControl.controlToken);
            assert.strictEqual(view.adminToken, rotatedAdmin.adminToken);
            rotatedControlToken = rotatedControl.controlToken;
            rotatedAdminToken = rotatedAdmin.adminToken;
        });

        await test('controller: updateSettings rejects invalid port, keeps server and rotated tokens intact', async () => {
            const view = await invokeIpc('agentApi:updateSettings', {port: 80});
            assert.ok(view.error && view.error.length > 0, 'invalid port should return error');
            assert.strictEqual(view.port, blockedPort);
            assert.strictEqual(view.enabled, true);
            assert.strictEqual(view.running, true);
            assert.strictEqual(view.actualPort, actualPort);
            assert.strictEqual(view.controlToken, rotatedControlToken);
            assert.strictEqual(view.adminToken, rotatedAdminToken);
            const stillOk = await request(actualPort, 'GET', '/api/v1/system', {token: rotatedControlToken});
            assert.strictEqual(stillOk.status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedAdminToken})).status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: CONTROL})).status, 401);
        });

        await test('controller: updateSettings enabled=false stops server & removes discovery; enabled=true restarts with fallback', async () => {
            const off = await invokeIpc('agentApi:updateSettings', {enabled: false});
            assert.strictEqual(off.enabled, false);
            assert.strictEqual(off.running, false);
            assert.strictEqual(off.actualPort, null);
            assert.strictEqual(off.mcpUrl, null);
            assert.strictEqual(off.restBase, null);
            assert.strictEqual(off.controlToken, rotatedControlToken);
            assert.strictEqual(off.adminToken, rotatedAdminToken);
            assert.strictEqual(off.auditFile, auditFile);
            await expectConnectionRefused(actualPort);
            assert.ok(!fs.existsSync(path.join(userDataDir, AGENT_API_INFO_FILE)), 'discovery removed when disabled');

            const on = await invokeIpc('agentApi:updateSettings', {enabled: true});
            assert.strictEqual(on.enabled, true);
            assert.strictEqual(on.running, true, JSON.stringify(on));
            assert.ok(on.actualPort > 0);
            assert.notStrictEqual(on.actualPort, blockedPort, 'blocked configured port should still fall back');
            const discovery = JSON.parse(fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8'));
            assert.strictEqual(discovery.port, on.actualPort);
            assert.strictEqual((await request(on.actualPort, 'GET', '/api/v1/system', {token: rotatedControlToken})).status, 200);
            actualPort = on.actualPort;
        });

        await test('controller: updateSettings port change rebinds and rewrites discovery', async () => {
            const freeServer = http.createServer();
            const freePort = await listenOnRandomPort(freeServer);
            await closeServer(freeServer);
            const oldPort = actualPort;
            const view = await invokeIpc('agentApi:updateSettings', {port: freePort});
            assert.strictEqual(view.port, freePort);
            assert.strictEqual(view.enabled, true);
            assert.strictEqual(view.running, true, JSON.stringify(view));
            assert.strictEqual(view.actualPort, freePort);
            assert.strictEqual(view.mcpUrl, `http://127.0.0.1:${freePort}/mcp`);
            assert.strictEqual(view.restBase, `http://127.0.0.1:${freePort}/api/v1`);
            assert.strictEqual(view.controlToken, rotatedControlToken);
            assert.strictEqual(view.adminToken, rotatedAdminToken);
            const discovery = JSON.parse(fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8'));
            assert.strictEqual(discovery.port, freePort);
            assert.strictEqual(discovery.mcpUrl, view.mcpUrl);
            actualPort = freePort;
            await expectConnectionRefused(oldPort);
            assert.strictEqual((await request(freePort, 'GET', '/api/v1/system', {token: rotatedControlToken})).status, 200);
            assert.strictEqual((await request(freePort, 'GET', '/api/v1/system', {token: rotatedAdminToken})).status, 200);
        });

        await test('controller: stop() closes port, removes discovery & rejects further use; unregister removes IPC', async () => {
            await controller.stop();
            const view = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(view.running, false);
            assert.strictEqual(view.actualPort, null);
            assert.ok(!fs.existsSync(path.join(userDataDir, AGENT_API_INFO_FILE)));
            await expectConnectionRefused(actualPort);
            await controller.stop();
            controller.unregister();
            for (const channel of ['agentApi:getSettings', 'agentApi:updateSettings', 'agentApi:rotateToken', 'agentApi:getAudit']) {
                assert.ok(!ipcHandlers.has(channel), channel);
            }
            assert.strictEqual(fakeApp.listenerCount('browser-window-created'), 0);
        });
    } finally {
        try {
            await controller.stop();
        } catch {
            /* 忽略 */
        }
        await closeServer(blocker);
    }

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
