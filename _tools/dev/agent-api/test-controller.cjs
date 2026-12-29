'use strict';

/**
 * AgentApiController 组装/生命周期测试（stub electron，真实 ToolRegistry + 真实曲库工具注册 + 真实 AgentBridge 注册）。
 * 依赖：先由 run-tests.cjs 把主进程编译到 temp/agent-api-w5/build（或设置 AGENT_API_BUILD_DIR）。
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
const {AGENT_API_INFO_FILE} = agentModule('AgentDiscovery');
const {TOOL_DEFINITIONS} = agentModule('ToolRegistry');

const TOKEN = 'a'.repeat(43);
const NEW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n      ') : error}`);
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
    return {status: response.status, text, json, headers: response.headers};
}

async function invokeIpc(channel, ...args) {
    const handler = ipcHandlers.get(channel);
    assert.ok(handler, `IPC handler ${channel} should be registered`);
    return handler({sender: null}, ...args);
}

async function expectConnectionRefused(port) {
    let refused = false;
    try {
        await request(port, 'GET', '/api/v1/system', {token: TOKEN});
    } catch {
        refused = true;
    }
    assert.strictEqual(refused, true, `port ${port} should be closed`);
}

(async () => {
    const tmpRoot = path.join(WORK_DIR, 'tmp-controller');
    fs.rmSync(tmpRoot, {recursive: true, force: true});
    fs.mkdirSync(tmpRoot, {recursive: true});
    const userDataDir = path.join(tmpRoot, 'userData');
    fs.mkdirSync(userDataDir, {recursive: true});

    const blocker = http.createServer();
    const blockedPort = await listenOnRandomPort(blocker);
    fs.writeFileSync(path.join(userDataDir, 'agent-api-settings.json'), JSON.stringify({
        version: 1,
        enabled: true,
        port: blockedPort,
        token: TOKEN,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z'
    }, null, 2), 'utf8');

    const controller = new AgentApiController({
        userDataDir,
        appVersion: APP_VERSION,
        windowManager: {getMainWindow: () => null},
        libraryCacheManager: {},
        similarity: {},
        libraryController: {},
        settingsController: {},
        analysisController: {}
    });
    controller.register();
    let actualPort = null;
    let rotatedToken = null;

    try {
        await test('controller: register() exposes agentApi IPC handlers and bridge window hook', () => {
            assert.ok(ipcHandlers.has('agentApi:getSettings'));
            assert.ok(ipcHandlers.has('agentApi:updateSettings'));
            assert.ok(ipcHandlers.has('agentApi:rotateToken'));
            assert.ok(fakeApp.listenerCount('browser-window-created') >= 1);
        });

        await test('controller: start() falls back to listen(0) on EADDRINUSE, writes discovery & view', async () => {
            await controller.start();
            const view = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(view.enabled, true);
            assert.strictEqual(view.port, blockedPort);
            assert.strictEqual(view.running, true, JSON.stringify(view));
            assert.ok(view.actualPort > 0);
            assert.notStrictEqual(view.actualPort, blockedPort);
            assert.strictEqual(view.mcpUrl, `http://127.0.0.1:${view.actualPort}/mcp`);
            assert.strictEqual(view.restBase, `http://127.0.0.1:${view.actualPort}/api/v1`);
            assert.strictEqual(view.token, TOKEN);
            assert.strictEqual(view.error, undefined);
            actualPort = view.actualPort;

            const discovery = JSON.parse(fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8'));
            assert.strictEqual(discovery.port, actualPort);
            assert.strictEqual(discovery.pid, process.pid);
            assert.strictEqual(discovery.host, '127.0.0.1');
            assert.strictEqual(discovery.mcpUrl, view.mcpUrl);
            assert.strictEqual(discovery.restBase, view.restBase);
            assert.strictEqual(discovery.token, undefined);
        });

        await test('controller: real HTTP serves system_info with version/port; bad token 401', async () => {
            const ok = await request(actualPort, 'GET', '/api/v1/system', {token: TOKEN});
            assert.strictEqual(ok.status, 200, ok.text);
            assert.strictEqual(ok.json.ok, true);
            assert.strictEqual(ok.json.data.version, APP_VERSION);
            assert.strictEqual(ok.json.data.port, actualPort);
            assert.strictEqual(ok.json.data.running, true);
            const bad = await request(actualPort, 'GET', '/api/v1/system', {token: 'wrong'});
            assert.strictEqual(bad.status, 401);
        });

        await test('controller: 19 tools registered (8 W2 + 11 controller) and served by tools/list', async () => {
            const init = await request(actualPort, 'POST', '/mcp', {
                token: TOKEN,
                body: {
                    jsonrpc: '2.0', id: 1, method: 'initialize',
                    params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'w1', version: '1'}}
                }
            });
            assert.strictEqual(init.status, 200, init.text);
            const sessionId = init.headers.get('mcp-session-id');
            assert.ok(sessionId);
            const list = await request(actualPort, 'POST', '/mcp', {
                token: TOKEN,
                headers: {'Mcp-Session-Id': sessionId},
                body: {jsonrpc: '2.0', id: 2, method: 'tools/list'}
            });
            assert.strictEqual(list.status, 200);
            const names = list.json.result.tools.map(tool => tool.name);
            assert.strictEqual(names.length, 19);
            assert.deepStrictEqual(names, TOOL_DEFINITIONS.map(tool => tool.name));
            const del = await request(actualPort, 'DELETE', '/mcp', {
                token: TOKEN,
                headers: {'Mcp-Session-Id': sessionId}
            });
            assert.strictEqual(del.status, 204);
        });

        await test('controller: playlist_play input validation (XOR playlist/tracks, object shape)', async () => {
            const both = await request(actualPort, 'POST', '/api/v1/player/playlist', {
                token: TOKEN, body: {tracks: ['a'], playlist: 'x'}
            });
            assert.strictEqual(both.status, 400, both.text);
            assert.strictEqual(both.json.error.code, 'INVALID_ARGUMENT');
            const neither = await request(actualPort, 'POST', '/api/v1/player/playlist', {token: TOKEN, body: {}});
            assert.strictEqual(neither.status, 400);
            assert.strictEqual(neither.json.error.code, 'INVALID_ARGUMENT');
            const bothKeys = await request(actualPort, 'POST', '/api/v1/player/playlist', {
                token: TOKEN, body: {playlist: {id: 'x', name: 'y'}}
            });
            assert.strictEqual(bothKeys.status, 400);
            assert.strictEqual(bothKeys.json.error.code, 'INVALID_ARGUMENT');
        });

        await test('controller: rotateToken invalidates old token immediately and persists', async () => {
            const view = await invokeIpc('agentApi:rotateToken');
            assert.match(view.token, NEW_TOKEN_PATTERN);
            assert.notStrictEqual(view.token, TOKEN);
            assert.strictEqual(view.running, true);
            assert.strictEqual(view.actualPort, actualPort);
            rotatedToken = view.token;
            const old = await request(actualPort, 'GET', '/api/v1/system', {token: TOKEN});
            assert.strictEqual(old.status, 401);
            const fresh = await request(actualPort, 'GET', '/api/v1/system', {token: rotatedToken});
            assert.strictEqual(fresh.status, 200);
            const onDisk = JSON.parse(fs.readFileSync(path.join(userDataDir, 'agent-api-settings.json'), 'utf8'));
            assert.strictEqual(onDisk.token, rotatedToken);
        });

        await test('controller: updateSettings rejects invalid port, keeps server & token intact', async () => {
            const view = await invokeIpc('agentApi:updateSettings', {port: 80});
            assert.ok(view.error && view.error.length > 0);
            assert.strictEqual(view.port, blockedPort);
            assert.strictEqual(view.running, true);
            assert.strictEqual(view.actualPort, actualPort);
            assert.strictEqual(view.token, rotatedToken);
            const stillOk = await request(actualPort, 'GET', '/api/v1/system', {token: rotatedToken});
            assert.strictEqual(stillOk.status, 200);
        });

        await test('controller: updateSettings enabled=false stops server, removes discovery; enabled=true restarts', async () => {
            const off = await invokeIpc('agentApi:updateSettings', {enabled: false});
            assert.strictEqual(off.enabled, false);
            assert.strictEqual(off.running, false);
            assert.strictEqual(off.actualPort, null);
            assert.strictEqual(off.mcpUrl, null);
            assert.strictEqual(off.restBase, null);
            assert.strictEqual(off.token, rotatedToken);
            await expectConnectionRefused(actualPort);
            assert.ok(!fs.existsSync(path.join(userDataDir, AGENT_API_INFO_FILE)));

            const on = await invokeIpc('agentApi:updateSettings', {enabled: true});
            assert.strictEqual(on.enabled, true);
            assert.strictEqual(on.running, true, JSON.stringify(on));
            assert.ok(on.actualPort > 0);
            assert.notStrictEqual(on.actualPort, blockedPort);
            const discovery = JSON.parse(fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8'));
            assert.strictEqual(discovery.port, on.actualPort);
            const ok = await request(on.actualPort, 'GET', '/api/v1/system', {token: rotatedToken});
            assert.strictEqual(ok.status, 200);
            actualPort = on.actualPort;
        });

        await test('controller: updateSettings port change rebinds and rewrites discovery', async () => {
            const freeServer = http.createServer();
            const freePort = await listenOnRandomPort(freeServer);
            await closeServer(freeServer);
            const view = await invokeIpc('agentApi:updateSettings', {port: freePort});
            assert.strictEqual(view.port, freePort);
            assert.strictEqual(view.running, true, JSON.stringify(view));
            assert.strictEqual(view.actualPort, freePort);
            assert.strictEqual(view.mcpUrl, `http://127.0.0.1:${freePort}/mcp`);
            const discovery = JSON.parse(fs.readFileSync(path.join(userDataDir, AGENT_API_INFO_FILE), 'utf8'));
            assert.strictEqual(discovery.port, freePort);
            await expectConnectionRefused(actualPort);
            const ok = await request(freePort, 'GET', '/api/v1/system', {token: rotatedToken});
            assert.strictEqual(ok.status, 200);
            actualPort = freePort;
        });

        await test('controller: stop() closes server, removes own discovery, rejects pending, unregister removes IPC', async () => {
            const before = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(before.running, true);
            await controller.stop();
            const after = await invokeIpc('agentApi:getSettings');
            assert.strictEqual(after.running, false);
            assert.strictEqual(after.actualPort, null);
            await expectConnectionRefused(actualPort);
            assert.ok(!fs.existsSync(path.join(userDataDir, AGENT_API_INFO_FILE)));
            await controller.stop();
            controller.unregister();
            assert.ok(!ipcHandlers.has('agentApi:getSettings'));
            assert.ok(!ipcHandlers.has('agentApi:updateSettings'));
            assert.ok(!ipcHandlers.has('agentApi:rotateToken'));
            assert.strictEqual(fakeApp.listenerCount('browser-window-created'), 0);
        });
    } finally {
        try {
            await controller.stop();
        } catch {
            /* 忽略清理失败 */
        }
        await closeServer(blocker);
    }

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
