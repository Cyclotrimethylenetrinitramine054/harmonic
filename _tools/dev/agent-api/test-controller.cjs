'use strict';

/**
 * AgentApiController 组装/生命周期测试（P0 合并版；stub electron + 真实 AgentBridge / ToolRegistry / AgentAuditLogger）。
 * 覆盖：37 工具注册（control 34 / admin 37）、v2 视图（controlToken/adminToken/auditFile）、EADDRINUSE 回退、scope 拒绝/可见性、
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
    const libraryBridgeState = {
        favoritePaths: [],
        recentItems: [],
        trackAssets: {cover: null, lyrics: null},
        errors: {},
        favoriteResponseOverride: null
    };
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
            if (libraryBridgeState.errors[method]) {
                respond({__error: libraryBridgeState.errors[method]});
                return;
            }
            if (method === 'library.getFavorites') {
                respond({paths: [...libraryBridgeState.favoritePaths]});
                return;
            }
            if (method === 'library.getRecent') {
                respond({items: libraryBridgeState.recentItems.map(item => ({...item}))});
                return;
            }
            if (method === 'library.setFavorite') {
                if (libraryBridgeState.favoriteResponseOverride) {
                    respond(libraryBridgeState.favoriteResponseOverride);
                    return;
                }
                const filePath = params.filePath;
                const favorite = params.favorite === true;
                const next = favorite
                    ? Array.from(new Set([...libraryBridgeState.favoritePaths, filePath]))
                    : libraryBridgeState.favoritePaths.filter(item => item !== filePath);
                libraryBridgeState.favoritePaths = next;
                respond({favorite: next.includes(filePath), count: next.length});
                return;
            }
            if (method === 'library.getTrackAssets') {
                respond(libraryBridgeState.trackAssets);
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

    // 可注入时钟：宽限到期用例无需真实等待（初始 2026-12-30T12:00:00Z）
    let clockNowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const controller = new AgentApiController({
        userDataDir,
        appVersion: APP_VERSION,
        windowManager: fakeWindowManager,
        libraryCacheManager: {},
        similarity: {},
        libraryController: {},
        settingsController: {},
        analysisController: {},
        now: () => new Date(clockNowMs)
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
    const serviceCalls = [];
    libraryService.getFavorites = async (args, paths) => {
        serviceCalls.push({method: 'getFavorites', args: {...args}, paths: [...paths]});
        return {
            total: paths.length,
            limit: args.limit ?? 20,
            items: paths.map(filePath => ({
                fileId: null,
                filePath,
                fileName: 'x.mp3',
                title: 'x',
                artist: '',
                album: '',
                duration: 0,
                inLibrary: false
            }))
        };
    };
    libraryService.getRecent = async (args, items) => {
        serviceCalls.push({method: 'getRecent', args: {...args}, items: items.map(item => ({...item}))});
        return {
            total: items.length,
            limit: args.limit ?? 20,
            items: items.map(item => ({
                fileId: item.fileId ?? null,
                filePath: item.filePath,
                fileName: 'a.mp3',
                title: item.title ?? '',
                artist: '',
                album: '',
                duration: 0,
                playTime: item.playTime ?? null,
                inLibrary: false
            }))
        };
    };
    libraryService.resolveTrackSummary = async (ref) => {
        serviceCalls.push({method: 'resolveTrackSummary', ref});
        if (ref === 'missing') {
            throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: [ref]});
        }
        return {
            fileId: 'id-a',
            filePath: 'C:\\Music\\a.mp3',
            fileName: 'a.mp3',
            title: 'A',
            artist: 'Artist',
            album: 'Album',
            duration: 100
        };
    };
    libraryService.getTrackBase = async (args) => {
        serviceCalls.push({method: 'getTrackBase', args: {...args}});
        const hasFileId = typeof args.fileId === 'string' && args.fileId.trim().length > 0;
        const hasFilePath = typeof args.filePath === 'string' && args.filePath.trim().length > 0;
        if (!hasFileId && !hasFilePath) {
            throw new ToolError('INVALID_ARGUMENT', '必须提供 fileId 或 filePath 之一', {fields: ['fileId', 'filePath']});
        }
        const fileId = hasFileId ? args.fileId : 'id-from-path';
        if (fileId === 'missing') {
            throw new ToolError('TRACK_NOT_FOUND', 'track not found', {unresolved: [fileId]});
        }
        return {
            track: {
                fileId,
                filePath: args.filePath ?? 'C:\\Music\\a.mp3',
                fileName: 'a.mp3',
                title: 'A',
                artist: 'Artist',
                album: 'Album',
                albumArtist: '',
                genre: 'Pop',
                year: 2024,
                track: 1,
                disc: 1,
                duration: 100,
                bitrate: 320000,
                sampleRate: 44100,
                format: 'mp3',
                fileSize: 1234,
                lastModified: 111,
                addedAt: 222,
                hasCover: false
            },
            analyzed: true,
            tags: {style: 'pop', mood: 'happy', tempo: 120, keyIndex: 0, keyName: 'C', keyMode: 'major', valence: 0.5, arousal: 0.2},
            tagSource: 'analyzed',
            tagSources: {
                style: 'analyzed', mood: 'analyzed', tempo: 'analyzed', keyIndex: 'analyzed',
                keyName: 'analyzed', keyMode: 'analyzed', valence: 'analyzed', arousal: 'analyzed'
            }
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
        await test('controller: register() exposes 4 IPC handlers and registers all 37 tools', () => {
            for (const channel of ['agentApi:getSettings', 'agentApi:updateSettings', 'agentApi:rotateToken', 'agentApi:getAudit']) {
                assert.ok(ipcHandlers.has(channel), channel);
            }
            assert.ok(fakeApp.listenerCount('browser-window-created') >= 1, 'bridge window hook registered');
            assert.strictEqual(registry.list().length, 37);
            assert.strictEqual(registry.list('control').length, 34);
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
            assert.notStrictEqual(view.actualPort, view.port, 'fallback actual port differs from configured port');
            assert.ok(view.mcpUrl.includes(`:${view.actualPort}/mcp`), 'mcpUrl uses actual port');
            assert.ok(!view.mcpUrl.includes(`:${blockedPort}/`), 'mcpUrl must not use blocked configured port');
            assert.strictEqual(view.controlToken, CONTROL);
            assert.strictEqual(view.adminToken, ADMIN);
            assert.deepStrictEqual(view.tokenGrace, []);
            assert.strictEqual(view.auditFile, auditFile);
            assert.ok(view.auditFile.endsWith('agent-audit.jsonl'));
            assert.strictEqual(Object.prototype.hasOwnProperty.call(view, 'token'), false);
            assert.strictEqual(view.error, undefined);
            actualPort = view.actualPort;
            const discoveryPath = path.join(userDataDir, AGENT_API_INFO_FILE);
            assert.ok(fs.existsSync(discoveryPath));
            const discovery = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
            assert.strictEqual(discovery.port, actualPort);
            assert.strictEqual(discovery.port, view.actualPort);
            assert.strictEqual(discovery.pid, process.pid);
            assert.strictEqual(discovery.host, '127.0.0.1');
            assert.strictEqual(discovery.mcpUrl, view.mcpUrl);
            assert.strictEqual(discovery.restBase, view.restBase);
            assert.strictEqual(discovery.mcpUrl, `http://127.0.0.1:${actualPort}/mcp`);
            assert.strictEqual(discovery.restBase, `http://127.0.0.1:${actualPort}/api/v1`);
            assert.strictEqual(discovery.token, undefined);
            assert.ok(!/token/i.test(fs.readFileSync(discoveryPath, 'utf8')), 'discovery file must not contain token');
            assert.ok(!/grace/i.test(fs.readFileSync(discoveryPath, 'utf8')), 'discovery file must not contain grace');
            // 按发现文件中的端口/地址请求，确实命中正在监听的服务
            const viaDiscovery = await request(discovery.port, 'GET', '/api/v1/system', {token: CONTROL});
            assert.strictEqual(viaDiscovery.status, 200);
            assert.strictEqual(viaDiscovery.json.data.port, discovery.port);
        });

        await test('controller: live HTTP scope — control sees 34 tools, admin 37; control admin-only REST is 403', async () => {
            const controlTools = await mcpToolNames(actualPort, CONTROL);
            assert.strictEqual(controlTools.length, 34);
            for (const adminTool of ADMIN_ONLY) assert.ok(!controlTools.includes(adminTool));
            const adminTools = await mcpToolNames(actualPort, ADMIN);
            assert.strictEqual(adminTools.length, 37);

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

            // P1：控制令牌可直接用歌单写/收藏/最近/单曲详情（全部 control；经桥命令）
            const favoritesHttp = await request(actualPort, 'GET', '/api/v1/library/favorites?limit=3', {token: CONTROL});
            assert.strictEqual(favoritesHttp.status, 200, favoritesHttp.text);
            assert.strictEqual(favoritesHttp.json.data.limit, 3);
            const recentHttp = await request(actualPort, 'GET', '/api/v1/library/recent', {token: CONTROL});
            assert.strictEqual(recentHttp.status, 200, recentHttp.text);
            const favSetHttp = await request(actualPort, 'POST', '/api/v1/library/favorites/set', {
                token: CONTROL, body: {track: 'id-a', favorite: true}
            });
            assert.strictEqual(favSetHttp.status, 200, favSetHttp.text);
            assert.strictEqual(favSetHttp.json.data.favorite, true);
            const detailHttp = await request(actualPort, 'GET', '/api/v1/library/tracks/detail?fileId=id-a', {token: CONTROL});
            assert.strictEqual(detailHttp.status, 200, detailHttp.text);
            assert.strictEqual(detailHttp.json.data.track.fileId, 'id-a');
            assert.strictEqual(detailHttp.json.data.cover, null);
            assert.strictEqual(detailHttp.json.data.lyrics, null);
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

        await test('P1 favorites/recent: control tools call bridge, pass paths/items to library service, limits validated', async () => {
            libraryBridgeState.favoritePaths = ['C:\\Music\\a.mp3', 'C:\\Music\\missing.mp3'];
            libraryBridgeState.recentItems = [{
                filePath: 'C:\\Music\\a.mp3', fileId: 'id-a', title: 'A', artist: 'Artist', album: 'Album', duration: 100, playTime: 123456
            }];
            serviceCalls.length = 0;
            capturedRequests.length = 0;

            const fav = await callTool('library_get_favorites', {limit: 5});
            assert.strictEqual(fav.ok, true, JSON.stringify(fav));
            assert.deepStrictEqual(lastRequest('library.getFavorites').params, {});
            assert.strictEqual(fav.data.total, 2);
            assert.strictEqual(fav.data.limit, 5);
            const favCall = serviceCalls.find(call => call.method === 'getFavorites');
            assert.deepStrictEqual(favCall.args, {limit: 5});
            assert.deepStrictEqual(favCall.paths, ['C:\\Music\\a.mp3', 'C:\\Music\\missing.mp3']);
            for (const bad of [{limit: 0}, {limit: 101}, {limit: 1.5}]) {
                const invalid = await callTool('library_get_favorites', bad);
                assert.strictEqual(invalid.ok, false, JSON.stringify(bad));
                assert.strictEqual(invalid.error.code, 'INVALID_ARGUMENT', JSON.stringify(bad));
            }

            const recent = await callTool('library_get_recent', {});
            assert.strictEqual(recent.ok, true, JSON.stringify(recent));
            assert.deepStrictEqual(lastRequest('library.getRecent').params, {});
            assert.strictEqual(recent.data.limit, 20);
            assert.strictEqual(recent.data.items[0].playTime, 123456);
            const recentCall = serviceCalls.find(call => call.method === 'getRecent');
            assert.deepStrictEqual(recentCall.args, {});
            assert.strictEqual(recentCall.items[0].filePath, 'C:\\Music\\a.mp3');

            libraryBridgeState.errors['library.getFavorites'] = {code: 'RENDERER_UNAVAILABLE', message: 'renderer gone'};
            const failed = await callTool('library_get_favorites', {});
            assert.strictEqual(failed.ok, false);
            assert.strictEqual(failed.error.code, 'RENDERER_UNAVAILABLE');
            delete libraryBridgeState.errors['library.getFavorites'];
        });

        await test('P1 set_favorite: resolves track, writes renderer favorite state (idempotent), returns {favorite,count,track}', async () => {
            libraryBridgeState.favoritePaths = [];
            libraryBridgeState.favoriteResponseOverride = null;
            capturedRequests.length = 0;
            serviceCalls.length = 0;

            const added = await callTool('library_set_favorite', {track: 'id-a', favorite: true, clientRequestId: 'fav-1'});
            assert.strictEqual(added.ok, true, JSON.stringify(added));
            assert.deepStrictEqual(lastRequest('library.setFavorite').params, {filePath: 'C:\\Music\\a.mp3', favorite: true});
            assert.strictEqual(added.data.favorite, true);
            assert.strictEqual(added.data.count, 1);
            assert.strictEqual(added.data.track.fileId, 'id-a');
            assert.strictEqual(serviceCalls.find(call => call.method === 'resolveTrackSummary').ref, 'id-a');

            const callsAfter = countRequests('library.setFavorite');
            const replay = await callTool('library_set_favorite', {track: 'id-a', favorite: true, clientRequestId: 'fav-1'});
            assert.strictEqual(replay.ok, true);
            assert.strictEqual(replay.data.count, 1);
            assert.strictEqual(countRequests('library.setFavorite'), callsAfter, 'idempotent replay must not call bridge again');

            const again = await callTool('library_set_favorite', {track: 'C:\\Music\\a.mp3', favorite: true});
            assert.strictEqual(again.ok, true, JSON.stringify(again));
            assert.strictEqual(again.data.favorite, true);
            assert.strictEqual(again.data.count, 1);

            const conflict = await callTool('library_set_favorite', {track: 'id-a', favorite: false, clientRequestId: 'fav-1'});
            assert.strictEqual(conflict.ok, false);
            assert.strictEqual(conflict.error.details.reason, 'IDEMPOTENCY_KEY_CONFLICT');

            const removed = await callTool('library_set_favorite', {track: 'id-a', favorite: false});
            assert.strictEqual(removed.ok, true, JSON.stringify(removed));
            assert.strictEqual(removed.data.favorite, false);
            assert.strictEqual(removed.data.count, 0);

            capturedRequests.length = 0;
            const missing = await callTool('library_set_favorite', {track: 'missing', favorite: true});
            assert.strictEqual(missing.ok, false);
            assert.strictEqual(missing.error.code, 'TRACK_NOT_FOUND');
            assert.strictEqual(countRequests('library.setFavorite'), 0);

            libraryBridgeState.favoriteResponseOverride = {favorite: 'yes'};
            const invalid = await callTool('library_set_favorite', {track: 'id-a', favorite: true});
            assert.strictEqual(invalid.ok, false);
            assert.strictEqual(invalid.error.code, 'INTERNAL');
            libraryBridgeState.favoriteResponseOverride = null;

            const bad = await callTool('library_set_favorite', {track: 'id-a'});
            assert.strictEqual(bad.ok, false);
            assert.strictEqual(bad.error.code, 'INVALID_ARGUMENT');
        });

        await test('P1 library_get_track: merges main metadata/tags with renderer cover/lyrics; truncates; missing assets null; errors', async () => {
            capturedRequests.length = 0;
            libraryBridgeState.errors = {};
            libraryBridgeState.trackAssets = {
                cover: {source: 'embedded-cover', type: 'embedded', url: 'blob:https://example/abc', format: 'jpeg', mimeType: 'image/jpeg', size: 1234},
                lyrics: {source: 'embedded', format: 'lrc', content: '[00:01.00]' + 'a'.repeat(5000)}
            };
            const result = await callTool('library_get_track', {fileId: 'id-a'});
            assert.strictEqual(result.ok, true, JSON.stringify(result));
            const req = lastRequest('library.getTrackAssets');
            assert.deepStrictEqual(req.params, {
                track: {fileId: 'id-a', filePath: 'C:\\Music\\a.mp3', title: 'A', artist: 'Artist', album: 'Album', duration: 100}
            });
            assert.strictEqual(result.data.track.title, 'A');
            assert.strictEqual(result.data.analyzed, true);
            assert.strictEqual(result.data.tagSource, 'analyzed');
            assert.deepStrictEqual(result.data.cover, {
                source: 'embedded', type: 'embedded', filePath: null, url: null, format: 'jpeg', mimeType: 'image/jpeg', size: 1234
            });
            assert.strictEqual(result.data.lyrics.source, 'embedded');
            assert.strictEqual(result.data.lyrics.format, 'lrc');
            assert.strictEqual(result.data.lyrics.content.length, 4000);
            assert.strictEqual(result.data.lyrics.totalLength, 5010);
            assert.strictEqual(result.data.lyrics.truncated, true);

            libraryBridgeState.trackAssets = {
                cover: {source: 'manual', type: 'local-file', filePath: 'C:\\covers\\a.png', url: 'file:///C:/covers/a.png', format: 'png'},
                lyrics: {source: 'local', content: 'line one\nline two'}
            };
            const second = await callTool('library_get_track', {filePath: 'C:\\Music\\a.mp3'});
            assert.strictEqual(second.ok, true, JSON.stringify(second));
            assert.deepStrictEqual(second.data.cover, {
                source: 'manual', type: 'local-file', filePath: 'C:\\covers\\a.png', url: 'file:///C:/covers/a.png',
                format: 'png', mimeType: null, size: null
            });
            assert.deepStrictEqual(second.data.lyrics, {
                source: 'local', format: 'plain', content: 'line one\nline two', totalLength: 17, truncated: false
            });

            libraryBridgeState.trackAssets = {cover: null, lyrics: null};
            const empty = await callTool('library_get_track', {fileId: 'id-a'});
            assert.strictEqual(empty.ok, true, JSON.stringify(empty));
            assert.strictEqual(empty.data.cover, null);
            assert.strictEqual(empty.data.lyrics, null);

            const missing = await callTool('library_get_track', {fileId: 'missing'});
            assert.strictEqual(missing.ok, false);
            assert.strictEqual(missing.error.code, 'TRACK_NOT_FOUND');
            const neither = await callTool('library_get_track', {});
            assert.strictEqual(neither.ok, false);
            assert.strictEqual(neither.error.code, 'INVALID_ARGUMENT');

            libraryBridgeState.errors['library.getTrackAssets'] = {code: 'TIMEOUT', message: 'assets timeout'};
            const timedOut = await callTool('library_get_track', {fileId: 'id-a'});
            assert.strictEqual(timedOut.ok, false);
            assert.strictEqual(timedOut.error.code, 'TIMEOUT');
            delete libraryBridgeState.errors['library.getTrackAssets'];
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
            assert.deepStrictEqual(rotatedControl.tokenGrace, [], 'default rotation has no grace');
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: CONTROL})).status, 401);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedControl.controlToken})).status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: ADMIN})).status, 200);

            const rotatedAdmin = await invokeIpc('agentApi:rotateToken', {scope: 'admin'});
            assert.match(rotatedAdmin.adminToken, /^[A-Za-z0-9_-]{43}$/);
            assert.notStrictEqual(rotatedAdmin.adminToken, ADMIN);
            assert.strictEqual(rotatedAdmin.controlToken, rotatedControl.controlToken);
            assert.deepStrictEqual(rotatedAdmin.tokenGrace, [], 'default rotation has no grace');
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: ADMIN})).status, 401);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedAdmin.adminToken})).status, 200);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: rotatedControl.controlToken})).status, 200);

            assert.strictEqual((await mcpToolNames(actualPort, rotatedAdmin.adminToken)).length, 37);
            assert.strictEqual((await mcpToolNames(actualPort, rotatedControl.controlToken)).length, 34);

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

        await test('rotateToken grace: old tokens work with headers until expiry, view/status tracks grace, no token leaks', async () => {
            const oldControl = rotatedControlToken;
            const oldAdmin = rotatedAdminToken;
            assert.ok(oldControl && oldAdmin, 'previous test should have rotated tokens');

            // 非法 graceSeconds → 报错且不轮换
            for (const bad of [3601, -1, 1.5, '300']) {
                const invalid = await invokeIpc('agentApi:rotateToken', {scope: 'control', graceSeconds: bad});
                assert.ok(invalid.error && invalid.error.includes('graceSeconds'), `grace ${String(bad)} should be rejected`);
                assert.strictEqual(invalid.controlToken, oldControl);
                assert.strictEqual(invalid.adminToken, oldAdmin);
                assert.deepStrictEqual(invalid.tokenGrace, []);
            }

            // 轮换控制令牌，宽限 120 秒（时钟 12:00:00 → 12:02:00）
            const graceControl = await invokeIpc('agentApi:rotateToken', {scope: 'control', graceSeconds: 120});
            assert.strictEqual(graceControl.error, undefined);
            assert.match(graceControl.controlToken, /^[A-Za-z0-9_-]{43}$/);
            assert.notStrictEqual(graceControl.controlToken, oldControl);
            assert.strictEqual(graceControl.adminToken, oldAdmin);
            assert.strictEqual(graceControl.running, true);
            assert.strictEqual(graceControl.actualPort, actualPort);
            assert.ok(Array.isArray(graceControl.tokenGrace));
            assert.deepStrictEqual(graceControl.tokenGrace, [{
                scope: 'control',
                rotatedAt: '2026-12-30T12:00:00.000Z',
                expiresAt: '2026-12-30T12:02:00.000Z',
                remainingSeconds: 120
            }]);
            assert.ok(!JSON.stringify(graceControl).includes(oldControl), 'view must not expose old token');

            // 旧控制令牌宽限期内可用：REST 响应头带剩余时间/到期时间
            const oldRes = await request(actualPort, 'GET', '/api/v1/system', {token: oldControl});
            assert.strictEqual(oldRes.status, 200, oldRes.text);
            assert.strictEqual(oldRes.headers.get('x-agent-token-grace-remaining-seconds'), '120');
            assert.strictEqual(oldRes.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:02:00.000Z');
            assert.strictEqual(oldRes.headers.get('cache-control'), 'no-store');
            // 新令牌/管理令牌正常且不带宽限响应头
            const newRes = await request(actualPort, 'GET', '/api/v1/system', {token: graceControl.controlToken});
            assert.strictEqual(newRes.status, 200);
            assert.strictEqual(newRes.headers.get('x-agent-token-grace-remaining-seconds'), null);
            assert.strictEqual(newRes.headers.get('x-agent-token-grace-expires-at'), null);
            const adminRes = await request(actualPort, 'GET', '/api/v1/system', {token: oldAdmin});
            assert.strictEqual(adminRes.status, 200);
            assert.strictEqual(adminRes.headers.get('x-agent-token-grace-remaining-seconds'), null);

            // MCP 握手也带宽限响应头
            const oldMcpInit = await mcp(actualPort, oldControl, {
                jsonrpc: '2.0', id: 1, method: 'initialize',
                params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'grace-test', version: '1'}}
            });
            assert.strictEqual(oldMcpInit.status, 200, oldMcpInit.text);
            assert.strictEqual(oldMcpInit.headers.get('x-agent-token-grace-remaining-seconds'), '120');
            assert.strictEqual(oldMcpInit.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:02:00.000Z');
            const oldControlSession = oldMcpInit.headers.get('mcp-session-id');
            assert.ok(oldControlSession);

            // 时钟前进 30 秒（12:00:30）：轮换管理令牌，宽限 180 秒（第二参数形式）
            clockNowMs += 30 * 1000;
            const graceAdmin = await invokeIpc('agentApi:rotateToken', 'admin', {graceSeconds: 180});
            assert.strictEqual(graceAdmin.error, undefined);
            assert.match(graceAdmin.adminToken, /^[A-Za-z0-9_-]{43}$/);
            assert.notStrictEqual(graceAdmin.adminToken, oldAdmin);
            assert.strictEqual(graceAdmin.controlToken, graceControl.controlToken);
            const graceByScope = new Map(graceAdmin.tokenGrace.map(item => [item.scope, item]));
            assert.strictEqual(graceByScope.size, 2);
            assert.strictEqual(graceByScope.get('control').remainingSeconds, 90);
            assert.strictEqual(graceByScope.get('control').expiresAt, '2026-12-30T12:02:00.000Z');
            assert.strictEqual(graceByScope.get('admin').rotatedAt, '2026-12-30T12:00:30.000Z');
            assert.strictEqual(graceByScope.get('admin').expiresAt, '2026-12-30T12:03:30.000Z');
            assert.strictEqual(graceByScope.get('admin').remainingSeconds, 180);
            assert.ok(!JSON.stringify(graceAdmin).includes(oldControl), 'view must not expose old control token');
            assert.ok(!JSON.stringify(graceAdmin).includes(oldAdmin), 'view must not expose old admin token');

            const oldAdminRes = await request(actualPort, 'GET', '/api/v1/system', {token: oldAdmin});
            assert.strictEqual(oldAdminRes.status, 200, oldAdminRes.text);
            assert.strictEqual(oldAdminRes.headers.get('x-agent-token-grace-remaining-seconds'), '180');
            assert.strictEqual(oldAdminRes.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:03:30.000Z');

            // 旧控制令牌通过 MCP 调用工具仍为 control scope（34 工具）；旧管理令牌仍为 admin scope（37 工具）
            const controlCall = await mcp(actualPort, oldControl, {
                jsonrpc: '2.0', id: 2, method: 'tools/call',
                params: {name: 'system_info', arguments: {}}
            }, oldControlSession);
            assert.strictEqual(controlCall.status, 200, controlCall.text);
            assert.ok(!controlCall.json.result.isError, controlCall.text);
            const controlList = await mcp(actualPort, oldControl, {
                jsonrpc: '2.0', id: 3, method: 'tools/list'
            }, oldControlSession);
            assert.strictEqual(controlList.status, 200, controlList.text);
            assert.strictEqual(controlList.json.result.tools.length, 34, 'old control token keeps control scope');
            const oldAdminInit = await mcp(actualPort, oldAdmin, {
                jsonrpc: '2.0', id: 4, method: 'initialize',
                params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'grace-admin-test', version: '1'}}
            });
            assert.strictEqual(oldAdminInit.status, 200, oldAdminInit.text);
            assert.strictEqual(oldAdminInit.headers.get('x-agent-token-grace-remaining-seconds'), '180');
            const adminList = await mcp(actualPort, oldAdmin, {
                jsonrpc: '2.0', id: 5, method: 'tools/list'
            }, oldAdminInit.headers.get('mcp-session-id'));
            assert.strictEqual(adminList.status, 200, adminList.text);
            assert.strictEqual(adminList.json.result.tools.length, 37, 'old admin token keeps admin scope');

            // 审计/发现文件不得出现旧令牌或宽限记录；配置文件中保留宽限记录（仅配置）
            const auditText = fs.readFileSync(auditFile, 'utf8');
            assert.ok(!auditText.includes(oldControl) && !auditText.includes(oldAdmin), 'audit must not contain tokens');
            const discoveryText = fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8');
            assert.ok(!/token|grace/i.test(discoveryText), 'discovery file must not contain token/grace');
            const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'agent-api-settings.json'), 'utf8'));
            assert.strictEqual(persisted.grace.control.token, oldControl);
            assert.strictEqual(persisted.grace.admin.token, oldAdmin);

            // 时钟推进到 control 宽限到期（12:02:00）：旧控制令牌严格 401 且无宽限头；admin 宽限仍有效
            clockNowMs = Date.parse('2026-12-30T12:02:00.000Z');
            const expiredControl = await request(actualPort, 'GET', '/api/v1/system', {token: oldControl});
            assert.strictEqual(expiredControl.status, 401);
            assert.strictEqual(expiredControl.headers.get('x-agent-token-grace-remaining-seconds'), null);
            assert.strictEqual(expiredControl.headers.get('x-agent-token-grace-expires-at'), null);
            // 已有 MCP 会话也不能让过期旧令牌复活
            const expiredMcp = await mcp(actualPort, oldControl, {
                jsonrpc: '2.0', id: 5, method: 'tools/call',
                params: {name: 'system_info', arguments: {}}
            }, oldControlSession);
            assert.strictEqual(expiredMcp.status, 401);
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: graceControl.controlToken})).status, 200);
            const stillAdmin = await request(actualPort, 'GET', '/api/v1/system', {token: oldAdmin});
            assert.strictEqual(stillAdmin.status, 200);
            assert.strictEqual(stillAdmin.headers.get('x-agent-token-grace-remaining-seconds'), '90');
            const viewAfterControlExpiry = await invokeIpc('agentApi:getSettings');
            assert.deepStrictEqual(viewAfterControlExpiry.tokenGrace.map(item => item.scope), ['admin']);
            assert.strictEqual(viewAfterControlExpiry.tokenGrace[0].remainingSeconds, 90);

            // 时钟推进到 admin 宽限到期（12:03:30）：旧管理令牌 401，view 无宽限
            clockNowMs = Date.parse('2026-12-30T12:03:30.000Z');
            assert.strictEqual((await request(actualPort, 'GET', '/api/v1/system', {token: oldAdmin})).status, 401);
            const viewAfterAll = await invokeIpc('agentApi:getSettings');
            assert.deepStrictEqual(viewAfterAll.tokenGrace, []);

            rotatedControlToken = graceControl.controlToken;
            rotatedAdminToken = graceAdmin.adminToken;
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
