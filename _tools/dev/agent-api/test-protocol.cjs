'use strict';

/**
 * Agent API 协议层测试（P0 + P1）：AgentApiServer / AgentAuth / McpHandler / RestRouter（假 executor，纯 Node，无 Electron）。
 * 覆盖：37 工具、control(34)/admin(37) 可见性、tools/list 不暴露 requiredScope、双令牌与旧单令牌兼容、
 * MCP 会话不绑定 scope、REST 37 条路由（含 5 条 P0 + 2 条 job + 2 条 wait/cancel-pending + 1 条 library/similar + 8 条 B1/B2）、幂等 clientRequestId、鉴权/边界。
 * 依赖：先由 run-tests.cjs 把主进程编译到 temp/agent-api-p0-wd/build（或设置 AGENT_API_BUILD_DIR）。
 * 运行：node _tools/dev/agent-api/test-protocol.cjs
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const {agentModule} = require(path.join(__dirname, '_paths.cjs'));
const {
    EXPECTED_TOOL_NAMES,
    CONTROL_TOOL_NAMES,
    ADMIN_ONLY_TOOL_NAMES,
    APP_VERSION,
    registerFakeTools,
    countOf,
    resetCounts
} = require(path.join(__dirname, 'fake-tools.cjs'));

const {ToolRegistry, ToolError, TOOL_DEFINITIONS} = agentModule('ToolRegistry');
const {AgentApiServer} = agentModule('AgentApiServer');
const {McpHandler} = agentModule('McpHandler');
const {AGENT_REST_ROUTES} = agentModule('RestRouter');

const TOKENS = {control: 'c'.repeat(43), admin: 'a'.repeat(43)};
const LEGACY_TOKEN = 'l'.repeat(43);
const APP_VERSION_EXPECTED = APP_VERSION;

const NEW_ROUTE_KEYS = [
    'POST /api/v1/player/play-track',
    'POST /api/v1/player/queue/insert-next',
    'POST /api/v1/player/queue/jump',
    'POST /api/v1/player/queue/remove',
    'GET /api/v1/player/operation',
    'GET /api/v1/jobs/status',
    'POST /api/v1/jobs/cancel',
    'POST /api/v1/player/cancel-pending',
    'GET /api/v1/player/wait',
    'GET /api/v1/library/tracks/detail',
    'POST /api/v1/library/playlists/create',
    'POST /api/v1/library/playlists/add-tracks',
    'POST /api/v1/library/playlists/remove-tracks',
    'POST /api/v1/library/playlists/rename',
    'GET /api/v1/library/favorites',
    'POST /api/v1/library/favorites/set',
    'GET /api/v1/library/recent'
];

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

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function startServer(options = {}) {
    const registry = options.registry ?? new ToolRegistry();
    if (!options.registry) registerFakeTools(registry, ToolError);
    const serverOptions = {
        registry,
        appVersion: APP_VERSION,
        logger: () => {}
    };
    if (options.tokens !== undefined) {
        serverOptions.tokens = options.tokens;
        if (options.token !== undefined) serverOptions.token = options.token;
    } else if (options.token !== undefined) {
        serverOptions.token = options.token;
    } else {
        serverOptions.tokens = TOKENS;
    }
    if (options.mcpHandler) serverOptions.mcpHandler = options.mcpHandler;
    const server = new AgentApiServer(serverOptions);
    const port = await server.listen(0);
    return {server, registry, port, base: `http://127.0.0.1:${port}`};
}

async function api(port, method, pathname, options = {}) {
    const headers = {...(options.headers ?? {})};
    const token = options.token === undefined ? TOKENS.admin : options.token;
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (options.rawBody !== undefined) {
        payload = options.rawBody;
        if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json';
        }
    } else if (options.body !== undefined) {
        payload = JSON.stringify(options.body);
        if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json';
        }
    }
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {method, headers, body: payload});
    const text = await response.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }
    return {status: response.status, headers: response.headers, text, json};
}

function rawRequest(port, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            method: options.method ?? 'GET',
            path: options.path ?? '/',
            headers: options.headers ?? {}
        }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = text ? JSON.parse(text) : null;
                } catch {
                    json = null;
                }
                resolve({status: response.statusCode, headers: response.headers, text, json});
            });
        });
        req.on('error', reject);
        if (options.body !== undefined) req.write(options.body);
        req.end();
    });
}

function mcp(port, message, options = {}) {
    const headers = {...(options.headers ?? {})};
    if (options.sessionId) headers['Mcp-Session-Id'] = options.sessionId;
    if (options.protocolVersion) headers['MCP-Protocol-Version'] = options.protocolVersion;
    return api(port, 'POST', '/mcp', {token: options.token, headers, body: message});
}

async function initialize(port, protocolVersion = '2025-11-25', token = TOKENS.admin) {
    const response = await mcp(port, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {protocolVersion, capabilities: {}, clientInfo: {name: 'p0-test', version: '1.0'}}
    }, {token});
    assert.strictEqual(response.status, 200, `initialize status ${response.status}: ${response.text}`);
    const sessionId = response.headers.get('mcp-session-id');
    assert.ok(sessionId, 'initialize must return Mcp-Session-Id');
    return {response, sessionId};
}

function assertToolsShape(tools) {
    for (const tool of tools) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(tool, 'requiredScope'), false, `${tool.name} must not expose requiredScope`);
        assert.deepStrictEqual(Object.keys(tool).sort(), ['annotations', 'description', 'inputSchema', 'name'], `${tool.name} keys`);
        assert.strictEqual(tool.inputSchema.type, 'object');
        assert.ok(typeof tool.description === 'string' && tool.description.length > 0);
        assert.ok(tool.annotations && typeof tool.annotations === 'object');
        const properties = tool.inputSchema.properties ?? {};
        const isReadOnly = tool.annotations.readOnlyHint === true;
        if (isReadOnly) {
            assert.strictEqual(Object.prototype.hasOwnProperty.call(properties, 'clientRequestId'), false,
                `${tool.name} is read-only and must not expose clientRequestId`);
        } else {
            assert.strictEqual(Object.prototype.hasOwnProperty.call(properties, 'clientRequestId'), true,
                `${tool.name} is a write tool and must expose clientRequestId`);
        }
    }
}

(async () => {
    // ---------------------------------------------------------------- 端口/生命周期
    await test('server: port conflict surfaces EADDRINUSE; listen(0) fallback works; close frees port', async () => {
        const first = await startServer();
        const registry = new ToolRegistry();
        registerFakeTools(registry, ToolError);
        const secondServer = new AgentApiServer({registry, tokens: TOKENS, appVersion: APP_VERSION, logger: () => {}});
        let conflict = null;
        try {
            await secondServer.listen(first.port);
        } catch (error) {
            conflict = error;
        }
        assert.ok(conflict, 'second listen on the same port must reject');
        assert.strictEqual(conflict.code, 'EADDRINUSE');
        const fallbackPort = await secondServer.listen(0);
        assert.ok(fallbackPort > 0 && fallbackPort !== first.port);
        assert.strictEqual(secondServer.actualPort, fallbackPort);
        assert.strictEqual(secondServer.isRunning, true);
        secondServer.close();
        assert.strictEqual(secondServer.isRunning, false);
        assert.strictEqual(secondServer.actualPort, null);

        // 关闭后端口释放、连接被拒
        first.server.close();
        let refused = false;
        try {
            await api(first.port, 'GET', '/api/v1/system');
        } catch {
            refused = true;
        }
        assert.strictEqual(refused, true, 'closed server must refuse connections');

        // 端口可被重新监听
        const thirdRegistry = new ToolRegistry();
        registerFakeTools(thirdRegistry, ToolError);
        const third = new AgentApiServer({registry: thirdRegistry, tokens: TOKENS, appVersion: APP_VERSION, logger: () => {}});
        const rebound = await third.listen(first.port);
        assert.strictEqual(rebound, first.port);
        third.close();
        secondServer.close();
    });

    await test('server: close() destroys in-flight connections synchronously', async () => {
        const started = await startServer();
        const pending = api(started.port, 'GET', '/api/v1/library/tracks?text=slow')
            .then(response => ({ok: true, response}), error => ({ok: false, error}));
        await sleep(40);
        started.server.close();
        const outcome = await pending;
        assert.strictEqual(outcome.ok, false, 'in-flight request must be aborted by close()');
        assert.strictEqual(started.server.isRunning, false);
    });

    // ---------------------------------------------------------------- 鉴权
    await test('auth: 401 without/wrong token, 403 for Origin and bad Host, no CORS, no-store', async () => {
        const started = await startServer();
        try {
            const noToken = await api(started.port, 'GET', '/api/v1/system', {token: null});
            assert.strictEqual(noToken.status, 401);
            assert.strictEqual(noToken.json.ok, false);
            assert.strictEqual(noToken.json.error.code, 'UNAUTHORIZED');
            assert.strictEqual(noToken.headers.get('www-authenticate'), 'Bearer');
            assert.strictEqual(noToken.headers.get('cache-control'), 'no-store');
            assert.strictEqual(noToken.headers.get('access-control-allow-origin'), null);

            const wrong = await api(started.port, 'GET', '/api/v1/system', {token: 'wrong-token'});
            assert.strictEqual(wrong.status, 401);

            const badHost = await rawRequest(started.port, {
                path: '/api/v1/system',
                headers: {Host: 'evil.example', Authorization: `Bearer ${TOKENS.admin}`}
            });
            assert.strictEqual(badHost.status, 403);
            assert.strictEqual(badHost.json.error.code, 'FORBIDDEN');
            assert.strictEqual(badHost.headers['cache-control'], 'no-store');

            const withOrigin = await rawRequest(started.port, {
                path: '/api/v1/system',
                headers: {
                    Host: `127.0.0.1:${started.port}`,
                    Origin: 'http://127.0.0.1:7152',
                    Authorization: `Bearer ${TOKENS.admin}`
                }
            });
            assert.strictEqual(withOrigin.status, 403);
            assert.strictEqual(withOrigin.json.error.code, 'FORBIDDEN');
            assert.strictEqual(withOrigin.headers['access-control-allow-origin'], undefined);

            const ok = await api(started.port, 'GET', '/api/v1/system');
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.headers.get('cache-control'), 'no-store');
            assert.strictEqual(ok.headers.get('access-control-allow-origin'), null);

            const unknown = await api(started.port, 'GET', '/api/v1/nope');
            assert.strictEqual(unknown.status, 404);
            assert.strictEqual(unknown.json.error.code, 'NOT_FOUND');
            assert.strictEqual(unknown.headers.get('cache-control'), 'no-store');
        } finally {
            started.server.close();
        }
    });

    await test('auth: tokens option takes priority over legacy token; legacy single token still works as admin', async () => {
        const priority = await startServer({tokens: TOKENS, token: LEGACY_TOKEN});
        try {
            assert.strictEqual((await api(priority.port, 'GET', '/api/v1/system', {token: LEGACY_TOKEN})).status, 401);
            assert.strictEqual((await api(priority.port, 'GET', '/api/v1/system', {token: TOKENS.control})).status, 200);
            assert.strictEqual((await api(priority.port, 'GET', '/api/v1/system', {token: TOKENS.admin})).status, 200);
        } finally {
            priority.server.close();
        }

        const legacy = await startServer({token: LEGACY_TOKEN});
        try {
            assert.strictEqual((await api(legacy.port, 'GET', '/api/v1/system', {token: LEGACY_TOKEN})).status, 200);
            assert.strictEqual((await api(legacy.port, 'GET', '/api/v1/system', {token: TOKENS.control})).status, 401);
            const run = await api(legacy.port, 'POST', '/api/v1/analysis/run', {token: LEGACY_TOKEN, body: {}});
            assert.strictEqual(run.status, 200, run.text);
            assert.strictEqual(run.json.data.started, true);
            const {sessionId} = await initialize(legacy.port, '2025-11-25', LEGACY_TOKEN);
            const list = await mcp(legacy.port, {jsonrpc: '2.0', id: 2, method: 'tools/list'}, {
                token: LEGACY_TOKEN, sessionId
            });
            assert.strictEqual(list.status, 200);
            assert.strictEqual(list.json.result.tools.length, 37);
        } finally {
            legacy.server.close();
        }
    });

    // ---------------------------------------------------------------- MCP
    await test('mcp: initialize negotiates version, returns session + capabilities + serverInfo', async () => {
        const started = await startServer();
        try {
            const unknown = await initialize(started.port, '2024-11-05');
            assert.strictEqual(unknown.response.json.result.protocolVersion, '2025-11-25');
            assert.strictEqual(unknown.response.headers.get('content-type'), 'application/json');
            assert.strictEqual(unknown.response.headers.get('cache-control'), 'no-store');
            assert.strictEqual(unknown.response.json.jsonrpc, '2.0');
            assert.strictEqual(unknown.response.json.id, 1);
            assert.deepStrictEqual(unknown.response.json.result.capabilities, {tools: {listChanged: false}});
            assert.deepStrictEqual(unknown.response.json.result.serverInfo, {name: 'harmonic', version: APP_VERSION_EXPECTED});
            assert.match(unknown.sessionId, /^[A-Za-z0-9_-]{43}$/);

            const v2506 = await initialize(started.port, '2025-06-18');
            assert.strictEqual(v2506.response.json.result.protocolVersion, '2025-06-18');
            const v2511 = await initialize(started.port, '2025-11-25');
            assert.strictEqual(v2511.response.json.result.protocolVersion, '2025-11-25');

            const badInit = await mcp(started.port, {jsonrpc: '2.0', id: 3, method: 'initialize', params: {}});
            assert.strictEqual(badInit.status, 200);
            assert.strictEqual(badInit.json.error.code, -32602);
        } finally {
            started.server.close();
        }
    });

    await test('mcp: session enforcement, notification 202, ping, tools/list (37) without requiredScope and protocol header', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const {sessionId} = await initialize(port);

            const missingSession = await mcp(port, {jsonrpc: '2.0', id: 2, method: 'ping'});
            assert.strictEqual(missingSession.status, 400);
            const unknownSession = await mcp(port, {jsonrpc: '2.0', id: 2, method: 'ping'}, {sessionId: 'A'.repeat(43)});
            assert.strictEqual(unknownSession.status, 404);
            assert.strictEqual(unknownSession.json.error.code, -32001);

            const initializedNote = await mcp(port, {jsonrpc: '2.0', method: 'notifications/initialized'}, {sessionId});
            assert.strictEqual(initializedNote.status, 202);
            assert.strictEqual(initializedNote.text, '');

            const ping = await mcp(port, {jsonrpc: '2.0', id: 7, method: 'ping'}, {sessionId});
            assert.strictEqual(ping.status, 200);
            assert.deepStrictEqual(ping.json, {jsonrpc: '2.0', id: 7, result: {}});

            const list = await mcp(port, {jsonrpc: '2.0', id: 8, method: 'tools/list'}, {sessionId});
            assert.strictEqual(list.status, 200);
            const tools = list.json.result.tools;
            assert.strictEqual(TOOL_DEFINITIONS.length, 37);
            assert.strictEqual(tools.length, 37);
            assert.deepStrictEqual(tools.map(tool => tool.name), EXPECTED_TOOL_NAMES);
            // registry.list() 内部带 requiredScope；对外 MCP 响应只含 4 个标准字段
            const internal = started.registry.list();
            assert.strictEqual(internal.length, 37);
            assert.ok(internal.every(tool => tool.requiredScope === 'control' || tool.requiredScope === 'admin'));
            assertToolsShape(tools);

            const badProtocol = await mcp(port, {jsonrpc: '2.0', id: 9, method: 'ping'}, {
                sessionId,
                protocolVersion: '2025-01-01'
            });
            assert.strictEqual(badProtocol.status, 400);
            const goodProtocol = await mcp(port, {jsonrpc: '2.0', id: 10, method: 'ping'}, {
                sessionId,
                protocolVersion: '2025-11-25'
            });
            assert.strictEqual(goodProtocol.status, 200);

            const unknownMethod = await mcp(port, {jsonrpc: '2.0', id: 11, method: 'foo/bar'}, {sessionId});
            assert.strictEqual(unknownMethod.status, 200);
            assert.strictEqual(unknownMethod.json.error.code, -32601);

            const unknownNotification = await mcp(port, {jsonrpc: '2.0', method: 'notifications/something'}, {sessionId});
            assert.strictEqual(unknownNotification.status, 202);
            const clientResponse = await mcp(port, {jsonrpc: '2.0', id: 12, result: {}}, {sessionId});
            assert.strictEqual(clientResponse.status, 202);
        } finally {
            started.server.close();
        }
    });

    await test('mcp scope: control sees 34, admin 37, session not bound to scope, admin-only call FORBIDDEN envelope', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            resetCounts();
            const {sessionId: adminSession} = await initialize(port, '2025-11-25', TOKENS.admin);
            const adminList = await mcp(port, {jsonrpc: '2.0', id: 2, method: 'tools/list'}, {
                sessionId: adminSession, token: TOKENS.admin
            });
            assert.strictEqual(adminList.status, 200);
            assert.strictEqual(adminList.json.result.tools.length, 37);
            assert.deepStrictEqual(adminList.json.result.tools.map(tool => tool.name), EXPECTED_TOOL_NAMES);
            assertToolsShape(adminList.json.result.tools);

            const {sessionId: controlSession} = await initialize(port, '2025-11-25', TOKENS.control);
            const controlList = await mcp(port, {jsonrpc: '2.0', id: 3, method: 'tools/list'}, {
                sessionId: controlSession, token: TOKENS.control
            });
            assert.strictEqual(controlList.status, 200);
            assert.strictEqual(controlList.json.result.tools.length, 34);
            const controlNames = controlList.json.result.tools.map(tool => tool.name);
            assert.deepStrictEqual(controlNames, CONTROL_TOOL_NAMES);
            for (const adminTool of ADMIN_ONLY_TOOL_NAMES) {
                assert.ok(!controlNames.includes(adminTool), `${adminTool} must be hidden from control list`);
            }
            assertToolsShape(controlList.json.result.tools);

            // 同一个 admin 会话，换 control 令牌请求 → 按当次请求令牌裁决（34）
            const mixedList = await mcp(port, {jsonrpc: '2.0', id: 4, method: 'tools/list'}, {
                sessionId: adminSession, token: TOKENS.control
            });
            assert.strictEqual(mixedList.status, 200);
            assert.strictEqual(mixedList.json.result.tools.length, 34);
            const mixedAdminList = await mcp(port, {jsonrpc: '2.0', id: 5, method: 'tools/list'}, {
                sessionId: controlSession, token: TOKENS.admin
            });
            assert.strictEqual(mixedAdminList.status, 200);
            assert.strictEqual(mixedAdminList.json.result.tools.length, 37);

            // registry.list(scope)
            assert.strictEqual(started.registry.list('control').length, 34);
            assert.strictEqual(started.registry.list('admin').length, 37);
            assert.ok(started.registry.list('control').every(tool => tool.requiredScope === 'control'));
            assert.deepStrictEqual(started.registry.list('control').map(tool => tool.name), CONTROL_TOOL_NAMES);

            // control 令牌调用 admin-only 工具：HTTP 200 + isError=true + FORBIDDEN 信封，handler 不执行
            const adminArgs = {
                library_add_tracks: {paths: ['C:\\Music\\a.mp3']},
                library_add_folder: {path: 'C:\\Music'},
                analysis_run: {}
            };
            for (const adminTool of ADMIN_ONLY_TOOL_NAMES) {
                const denied = await mcp(port, {
                    jsonrpc: '2.0', id: 10, method: 'tools/call',
                    params: {name: adminTool, arguments: adminArgs[adminTool]}
                }, {sessionId: controlSession, token: TOKENS.control});
                assert.strictEqual(denied.status, 200, denied.text);
                assert.strictEqual(denied.json.result.isError, true);
                const envelope = JSON.parse(denied.json.result.content[0].text);
                assert.strictEqual(envelope.ok, false);
                assert.strictEqual(envelope.error.code, 'FORBIDDEN');
                assert.deepStrictEqual(envelope.error.details, {requiredScope: 'admin', scope: 'control'});
                assert.strictEqual(countOf(adminTool), 0, `${adminTool} handler must not run for control`);
            }
            // 同一 admin 会话 + control 令牌也按 control 拒绝
            const deniedMixed = await mcp(port, {
                jsonrpc: '2.0', id: 11, method: 'tools/call',
                params: {name: 'analysis_run', arguments: {}}
            }, {sessionId: adminSession, token: TOKENS.control});
            assert.strictEqual(deniedMixed.status, 200);
            assert.strictEqual(deniedMixed.json.result.isError, true);
            assert.strictEqual(JSON.parse(deniedMixed.json.result.content[0].text).error.code, 'FORBIDDEN');
            assert.strictEqual(countOf('analysis_run'), 0);

            // admin 令牌可用
            const allowed = await mcp(port, {
                jsonrpc: '2.0', id: 12, method: 'tools/call',
                params: {name: 'analysis_run', arguments: {}}
            }, {sessionId: adminSession, token: TOKENS.admin});
            assert.strictEqual(allowed.status, 200);
            assert.strictEqual(allowed.json.result.isError, false);
            const allowedEnvelope = JSON.parse(allowed.json.result.content[0].text);
            assert.strictEqual(allowedEnvelope.ok, true);
            assert.strictEqual(allowedEnvelope.data.started, true);
            assert.strictEqual(countOf('analysis_run'), 1);

            // control 令牌可调用 P0 新增播放工具
            const playTrack = await mcp(port, {
                jsonrpc: '2.0', id: 13, method: 'tools/call',
                params: {name: 'playback_play_track', arguments: {track: 'ref1'}}
            }, {sessionId: controlSession, token: TOKENS.control});
            assert.strictEqual(playTrack.status, 200);
            assert.strictEqual(playTrack.json.result.isError, false);
            const playEnvelope = JSON.parse(playTrack.json.result.content[0].text);
            assert.strictEqual(playEnvelope.ok, true);
            assert.deepStrictEqual(playEnvelope.data.echo, {track: 'ref1'});
            assert.strictEqual(playEnvelope.data.queueMode, 'insertNext');
        } finally {
            started.server.close();
        }
    });

    await test('mcp: tools/call success / business error / schema error / unknown tool / -32602', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const {sessionId} = await initialize(port);
            const ok = await mcp(port, {
                jsonrpc: '2.0', id: 20, method: 'tools/call',
                params: {name: 'library_search_tracks', arguments: {text: 'hello', analyzed: true, limit: 3}}
            }, {sessionId});
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.json.id, 20);
            assert.strictEqual(ok.json.result.isError, false);
            assert.strictEqual(ok.json.result.content[0].type, 'text');
            assert.deepStrictEqual(JSON.parse(ok.json.result.content[0].text), {
                ok: true,
                data: {total: 1, offset: 0, limit: 50, items: [], echo: {text: 'hello', analyzed: true, limit: 3}}
            });

            const business = await mcp(port, {
                jsonrpc: '2.0', id: 21, method: 'tools/call',
                params: {name: 'playlist_play', arguments: {tracks: ['fail']}}
            }, {sessionId});
            assert.strictEqual(business.status, 200);
            assert.strictEqual(business.json.result.isError, true);
            const parsedBusiness = JSON.parse(business.json.result.content[0].text);
            assert.strictEqual(parsedBusiness.ok, false);
            assert.strictEqual(parsedBusiness.error.code, 'TRACK_NOT_FOUND');

            const schemaError = await mcp(port, {
                jsonrpc: '2.0', id: 22, method: 'tools/call',
                params: {name: 'library_search_tracks', arguments: {bogus: 1}}
            }, {sessionId});
            assert.strictEqual(schemaError.status, 200);
            assert.strictEqual(schemaError.json.result.isError, true);
            assert.strictEqual(JSON.parse(schemaError.json.result.content[0].text).error.code, 'INVALID_ARGUMENT');

            const unknownTool = await mcp(port, {
                jsonrpc: '2.0', id: 23, method: 'tools/call',
                params: {name: 'no_such_tool', arguments: {}}
            }, {sessionId});
            assert.strictEqual(unknownTool.status, 200);
            assert.strictEqual(unknownTool.json.result.isError, true);
            assert.strictEqual(JSON.parse(unknownTool.json.result.content[0].text).error.code, 'NOT_FOUND');

            const missingName = await mcp(port, {
                jsonrpc: '2.0', id: 24, method: 'tools/call', params: {}
            }, {sessionId});
            assert.strictEqual(missingName.status, 200);
            assert.strictEqual(missingName.json.error.code, -32602);
            const badArguments = await mcp(port, {
                jsonrpc: '2.0', id: 25, method: 'tools/call',
                params: {name: 'library_search_tracks', arguments: 'nope'}
            }, {sessionId});
            assert.strictEqual(badArguments.status, 200);
            assert.strictEqual(badArguments.json.error.code, -32602);

            const internal = await mcp(port, {
                jsonrpc: '2.0', id: 26, method: 'tools/call',
                params: {name: 'library_search_tracks', arguments: {text: 'fail-internal'}}
            }, {sessionId});
            assert.strictEqual(internal.status, 200);
            assert.strictEqual(internal.json.result.isError, true);
            assert.ok(!internal.text.includes('boom secret'));
            assert.strictEqual(JSON.parse(internal.json.result.content[0].text).error.code, 'INTERNAL');
        } finally {
            started.server.close();
        }
    });

    await test('mcp: P0 new tool schemas validate clientRequestId and new params', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const {sessionId} = await initialize(port);
            const call = async (name, args) => {
                const response = await mcp(port, {
                    jsonrpc: '2.0', id: 30, method: 'tools/call', params: {name, arguments: args}
                }, {sessionId});
                assert.strictEqual(response.status, 200);
                return response.json.result;
            };
            const expectInvalid = async (name, args, label) => {
                const result = await call(name, args);
                assert.strictEqual(result.isError, true, `${label} should be invalid`);
                const envelope = JSON.parse(result.content[0].text);
                assert.strictEqual(envelope.error.code, 'INVALID_ARGUMENT', label);
            };

            await expectInvalid('playback_play_track', {}, 'play_track missing track');
            await expectInvalid('playback_play_track', {track: 'a', queueMode: 'append'}, 'play_track bad queueMode');
            await expectInvalid('playback_play_track', {track: 'a', clientRequestId: ''}, 'empty clientRequestId');
            await expectInvalid('playback_play_track', {track: 'a', clientRequestId: 123}, 'non-string clientRequestId');
            await expectInvalid('playback_play_track', {track: 'a', clientRequestId: 'x'.repeat(129)}, 'too long clientRequestId');
            await expectInvalid('playback_insert_next', {tracks: []}, 'insert_next empty tracks');
            await expectInvalid('playback_insert_next', {tracks: ['a'], clientRequestId: 'k', bogus: true}, 'insert_next extra arg');
            await expectInvalid('playback_jump_to', {}, 'jump missing target');
            await expectInvalid('playback_remove_from_queue', {target: -1}, 'remove negative target');
            await expectInvalid('playback_get_operation', {}, 'operation missing operationId');
            await expectInvalid('playback_get_state', {queueLimit: 501}, 'queueLimit > 500');
            await expectInvalid('playback_get_state', {queueLimit: 0}, 'queueLimit < 1');
            await expectInvalid('playback_get_state', {upcomingLimit: 21}, 'upcomingLimit > 20');
            await expectInvalid('playback_get_state', {upcomingLimit: -1}, 'upcomingLimit < 0');
            await expectInvalid('playlist_play', {tracks: ['a'], queueMode: 'bogus'}, 'queueMode enum');
            await expectInvalid('playlist_play', {tracks: ['a'], persistExplore: 'yes'}, 'persistExplore type');
            await expectInvalid('playlist_play', {tracks: ['a'], explore: 1.5}, 'explore range');
            await expectInvalid('analysis_run', {clientRequestId: 'x'.repeat(129)}, 'analysis_run long clientRequestId');
            await expectInvalid('analysis_run', {wait: 'yes'}, 'analysis_run wait type');
            await expectInvalid('library_add_folder', {path: 'C:\\Music', waitMs: -1}, 'add_folder waitMs < 0');
            await expectInvalid('library_add_tracks', {paths: ['C:\\a.mp3'], waitMs: 600001}, 'add_tracks waitMs > 600000');
            await expectInvalid('job_status', {}, 'job_status missing jobId');
            await expectInvalid('job_status', {jobId: ''}, 'job_status empty jobId');
            await expectInvalid('job_cancel', {}, 'job_cancel missing jobId');
            // P1 新工具 schema
            await expectInvalid('playback_wait_for_change', {}, 'wait missing sinceRevision');
            await expectInvalid('playback_wait_for_change', {sinceRevision: -1}, 'wait negative sinceRevision');
            await expectInvalid('playback_wait_for_change', {sinceRevision: 1.5}, 'wait fractional sinceRevision');
            await expectInvalid('playback_wait_for_change', {sinceRevision: 1, timeoutMs: -1}, 'wait negative timeoutMs');
            await expectInvalid('playback_wait_for_change', {sinceRevision: 1, timeoutMs: 25001}, 'wait timeoutMs > 25000');
            await expectInvalid('playback_wait_for_change', {sinceRevision: 1, timeoutMs: 1.5}, 'wait fractional timeoutMs');
            await expectInvalid('playback_wait_for_change', {sinceRevision: 1, bogus: true}, 'wait extra arg');
            await expectInvalid('playback_cancel_pending', {clientRequestId: 'x'.repeat(129)}, 'cancel_pending long clientRequestId');
            await expectInvalid('playback_cancel_pending', {bogus: 1}, 'cancel_pending extra arg');

            // 写工具带合法 clientRequestId 成功且 handler 不见该参数
            const insertOk = await call('playback_insert_next', {tracks: ['a', 'b'], clientRequestId: 'insert-1'});
            assert.strictEqual(insertOk.isError, false);
            const insertEnvelope = JSON.parse(insertOk.content[0].text);
            assert.deepStrictEqual(insertEnvelope.data.echo, {tracks: ['a', 'b']});
            assert.strictEqual(insertEnvelope.data.echo.clientRequestId, undefined);

            // P1：wait_for_change 只读（不被幂等缓存）；cancel_pending 写工具（同键重放只执行一次）
            resetCounts();
            const waitOk = await call('playback_wait_for_change', {sinceRevision: 3, timeoutMs: 0, clientRequestId: 'read-wait'});
            assert.strictEqual(waitOk.isError, false);
            const waitEnvelope = JSON.parse(waitOk.content[0].text);
            assert.strictEqual(waitEnvelope.data.changed, false);
            assert.strictEqual(waitEnvelope.data.revision, 3);
            assert.strictEqual(waitEnvelope.data.echo.sinceRevision, 3);
            assert.strictEqual(waitEnvelope.data.echo.timeoutMs, 0);
            assert.strictEqual(waitEnvelope.data.echo.clientRequestId, undefined);
            const waitAgain = await call('playback_wait_for_change', {sinceRevision: 3, timeoutMs: 0, clientRequestId: 'read-wait'});
            assert.strictEqual(waitAgain.isError, false);
            assert.strictEqual(countOf('playback_wait_for_change'), 2, 'read-only wait is never idempotency-cached');

            const cancelOk = await call('playback_cancel_pending', {clientRequestId: 'cancel-read'});
            assert.strictEqual(cancelOk.isError, false);
            const cancelEnvelope = JSON.parse(cancelOk.content[0].text);
            assert.strictEqual(cancelEnvelope.data.cancelledCount, 0);
            assert.deepStrictEqual(cancelEnvelope.data.cancelled, []);
            assert.strictEqual(cancelEnvelope.data.echo.clientRequestId, undefined);
            const cancelReplay = await call('playback_cancel_pending', {clientRequestId: 'cancel-read'});
            assert.strictEqual(cancelReplay.isError, false);
            assert.strictEqual(countOf('playback_cancel_pending'), 1, 'cancel_pending write tool is idempotent');
        } finally {
            started.server.close();
        }
    });

    await test('mcp: malformed JSON -> 400/-32700, invalid request -> 400/-32600, GET 405, DELETE 204', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const {sessionId} = await initialize(port);
            const badJson = await api(port, 'POST', '/mcp', {
                rawBody: '{"jsonrpc": "2.0", "method": '
            });
            assert.strictEqual(badJson.status, 400);
            assert.strictEqual(badJson.json.error.code, -32700);
            assert.strictEqual(badJson.json.jsonrpc, '2.0');

            const batch = await mcp(port, []);
            assert.strictEqual(batch.status, 400);
            assert.strictEqual(batch.json.error.code, -32600);

            const noMethod = await mcp(port, {jsonrpc: '2.0', id: 30});
            assert.strictEqual(noMethod.status, 400);
            assert.strictEqual(noMethod.json.error.code, -32600);

            const badVersion = await mcp(port, {jsonrpc: '1.0', id: 31, method: 'ping'});
            assert.strictEqual(badVersion.status, 400);
            assert.strictEqual(badVersion.json.error.code, -32600);

            const wrongType = await api(port, 'POST', '/mcp', {
                headers: {'Content-Type': 'text/plain'},
                rawBody: '{}'
            });
            assert.strictEqual(wrongType.status, 415);

            const get = await api(port, 'GET', '/mcp');
            assert.strictEqual(get.status, 405);
            assert.ok((get.headers.get('allow') ?? '').includes('POST'));
            assert.strictEqual(get.headers.get('cache-control'), 'no-store');

            const del = await api(port, 'DELETE', '/mcp', {headers: {'Mcp-Session-Id': sessionId}});
            assert.strictEqual(del.status, 204);
            assert.strictEqual(del.text, '');
            const afterDelete = await mcp(port, {jsonrpc: '2.0', id: 32, method: 'ping'}, {sessionId});
            assert.strictEqual(afterDelete.status, 404);
            const deleteAgain = await api(port, 'DELETE', '/mcp', {headers: {'Mcp-Session-Id': sessionId}});
            assert.strictEqual(deleteAgain.status, 404);
            const deleteNoSession = await api(port, 'DELETE', '/mcp');
            assert.strictEqual(deleteNoSession.status, 404);
        } finally {
            started.server.close();
        }
    });

    await test('mcp: session TTL 60min-style sliding expiry with fake clock', async () => {
        let clock = 100000;
        const registry = new ToolRegistry();
        registerFakeTools(registry, ToolError);
        const handler = new McpHandler(registry, {
            serverVersion: 'ttl-test',
            sessionTtlMs: 1000,
            now: () => clock
        });
        const server = new AgentApiServer({
            registry,
            tokens: TOKENS,
            appVersion: APP_VERSION,
            mcpHandler: handler,
            logger: () => {}
        });
        const port = await server.listen(0);
        try {
            const {sessionId} = await initialize(port);
            clock = 100900;
            assert.strictEqual((await mcp(port, {jsonrpc: '2.0', id: 40, method: 'ping'}, {sessionId})).status, 200);
            clock = 101800;
            assert.strictEqual((await mcp(port, {jsonrpc: '2.0', id: 41, method: 'ping'}, {sessionId})).status, 200);
            clock = 102900;
            const expired = await mcp(port, {jsonrpc: '2.0', id: 42, method: 'ping'}, {sessionId});
            assert.strictEqual(expired.status, 404);
            const fresh = await initialize(port);
            assert.notStrictEqual(fresh.sessionId, sessionId);
            assert.strictEqual((await mcp(port, {jsonrpc: '2.0', id: 43, method: 'ping'}, {sessionId: fresh.sessionId})).status, 200);
        } finally {
            server.close();
        }
    });

    // ---------------------------------------------------------------- REST
    await test('rest: all 37 routes cover 37 tools, with query coercion, body passthrough and 18 new routes', async () => {
        assert.strictEqual(TOOL_DEFINITIONS.length, 37);
        assert.strictEqual(AGENT_REST_ROUTES.length, 37);
        const routeKeys = AGENT_REST_ROUTES.map(route => `${route.method} ${route.path}`);
        assert.strictEqual(new Set(routeKeys).size, 37);
        assert.deepStrictEqual(
            AGENT_REST_ROUTES.map(route => route.tool).sort(),
            TOOL_DEFINITIONS.map(tool => tool.name).sort()
        );
        for (const key of NEW_ROUTE_KEYS) {
            assert.ok(routeKeys.includes(key), `missing new route ${key}`);
        }

        const started = await startServer();
        const port = started.port;
        try {
            const system = await api(port, 'GET', '/api/v1/system');
            assert.strictEqual(system.status, 200);
            assert.strictEqual(system.json.ok, true);
            assert.strictEqual(system.json.data.version, APP_VERSION_EXPECTED);
            assert.strictEqual(system.headers.get('content-type'), 'application/json');

            const folders = await api(port, 'GET', '/api/v1/library/folders');
            assert.deepStrictEqual(folders.json.data.echo, {});

            const query = '?text=hello&style=pop&mood=happy&bpmMin=90&bpmMax=130&keyName=C&keyMode=major'
                + '&valenceMin=-0.5&valenceMax=0.5&arousalMin=0&arousalMax=1&analyzed=true'
                + '&sort=bpm&order=desc&limit=5&offset=2';
            const tracks = await api(port, 'GET', `/api/v1/library/tracks${query}`);
            assert.strictEqual(tracks.status, 200);
            assert.deepStrictEqual(tracks.json.data.echo, {
                text: 'hello', style: 'pop', mood: 'happy',
                bpmMin: 90, bpmMax: 130, keyName: 'C', keyMode: 'major',
                valenceMin: -0.5, valenceMax: 0.5, arousalMin: 0, arousalMax: 1,
                analyzed: true, sort: 'bpm', order: 'desc', limit: 5, offset: 2
            });

            const analyzedFalse = await api(port, 'GET', '/api/v1/library/tracks?analyzed=false');
            assert.strictEqual(analyzedFalse.json.data.echo.analyzed, false);

            const similar = await api(port, 'GET',
                '/api/v1/library/similar?seed=id-a&k=5&explain=true&pool=id-a&pool=id-b');
            assert.strictEqual(similar.status, 200, similar.text);
            assert.deepStrictEqual(similar.json.data.echo, {
                seed: 'id-a', k: 5, explain: true, pool: ['id-a', 'id-b']
            });
            const similarMinimal = await api(port, 'GET', '/api/v1/library/similar?seed=id-a');
            assert.strictEqual(similarMinimal.status, 200, similarMinimal.text);
            assert.deepStrictEqual(similarMinimal.json.data.echo, {seed: 'id-a'});

            const playlists = await api(port, 'GET', '/api/v1/library/playlists');
            assert.deepStrictEqual(playlists.json.data.echo, {});

            const lookupId = await api(port, 'GET', '/api/v1/library/playlists/lookup?id=p1');
            assert.deepStrictEqual(lookupId.json.data.echo, {id: 'p1'});
            const lookupName = await api(port, 'GET', '/api/v1/library/playlists/lookup?name=My%20List');
            assert.deepStrictEqual(lookupName.json.data.echo, {name: 'My List'});

            const analysisStatus = await api(port, 'GET', '/api/v1/analysis/status');
            assert.deepStrictEqual(analysisStatus.json.data.echo, {});

            const state = await api(port, 'GET', '/api/v1/player/state?includeQueue=true&queueLimit=10');
            assert.deepStrictEqual(state.json.data.echo, {includeQueue: true, queueLimit: 10});
            const stateP0 = await api(port, 'GET', '/api/v1/player/state?includeQueue=true&queueLimit=500&upcomingLimit=20');
            assert.strictEqual(stateP0.status, 200);
            assert.deepStrictEqual(stateP0.json.data.echo, {includeQueue: true, queueLimit: 500, upcomingLimit: 20});

            const addTracks = await api(port, 'POST', '/api/v1/library/tracks', {
                body: {paths: ['C:\\a.mp3'], analyze: false}
            });
            assert.deepStrictEqual(addTracks.json.data.echo, {paths: ['C:\\a.mp3'], analyze: false});

            const addFolder = await api(port, 'POST', '/api/v1/library/folders', {
                body: {path: 'C:\\Music', register: true, analyze: false}
            });
            assert.deepStrictEqual(addFolder.json.data.echo, {path: 'C:\\Music', register: true, analyze: false});

            const runAnalysis = await api(port, 'POST', '/api/v1/analysis/run');
            assert.strictEqual(runAnalysis.status, 200);
            assert.strictEqual(runAnalysis.json.data.started, true);

            const playPlaylist = await api(port, 'POST', '/api/v1/player/playlist', {
                body: {tracks: ['a', 'b'], mode: 'shuffle', start: 1}
            });
            assert.deepStrictEqual(playPlaylist.json.data.echo, {tracks: ['a', 'b'], mode: 'shuffle', start: 1});

            for (const action of ['play', 'pause', 'toggle', 'next', 'previous']) {
                const response = await api(port, 'POST', `/api/v1/player/${action}`);
                assert.strictEqual(response.status, 200, `${action} status`);
                assert.strictEqual(response.json.ok, true, `${action} ok`);
                assert.ok(response.json.data.state, `${action} state`);
            }

            const seek = await api(port, 'POST', '/api/v1/player/seek', {body: {position: 12.5}});
            assert.deepStrictEqual(seek.json.data.echo, {position: 12.5});
            const volume = await api(port, 'POST', '/api/v1/player/volume', {body: {volume: 0.42}});
            assert.deepStrictEqual(volume.json.data.echo, {volume: 0.42});
            const mode = await api(port, 'POST', '/api/v1/player/mode', {body: {mode: 'radio'}});
            assert.deepStrictEqual(mode.json.data.echo, {mode: 'radio'});

            // P0 新增 5 条路由
            const playTrack = await api(port, 'POST', '/api/v1/player/play-track', {
                body: {track: 'ref-1', queueMode: 'replace'}
            });
            assert.strictEqual(playTrack.status, 200, playTrack.text);
            assert.deepStrictEqual(playTrack.json.data.echo, {track: 'ref-1', queueMode: 'replace'});

            const insertNext = await api(port, 'POST', '/api/v1/player/queue/insert-next', {
                body: {tracks: ['ref-1', 'ref-2']}
            });
            assert.strictEqual(insertNext.status, 200, insertNext.text);
            assert.deepStrictEqual(insertNext.json.data.echo, {tracks: ['ref-1', 'ref-2']});

            const jump = await api(port, 'POST', '/api/v1/player/queue/jump', {body: {target: 2}});
            assert.strictEqual(jump.status, 200, jump.text);
            assert.deepStrictEqual(jump.json.data.echo, {target: 2});

            const remove = await api(port, 'POST', '/api/v1/player/queue/remove', {
                body: {target: 'C:\\Music\\a.mp3'}
            });
            assert.strictEqual(remove.status, 200, remove.text);
            assert.deepStrictEqual(remove.json.data.echo, {target: 'C:\\Music\\a.mp3'});

            const operation = await api(port, 'GET', '/api/v1/player/operation?operationId=op-123');
            assert.strictEqual(operation.status, 200, operation.text);
            assert.strictEqual(operation.json.data.status, 'completed');
            assert.deepStrictEqual(operation.json.data.echo, {operationId: 'op-123'});

            // P1 长任务路由
            const jobStatus = await api(port, 'GET', '/api/v1/jobs/status?jobId=job-123');
            assert.strictEqual(jobStatus.status, 200, jobStatus.text);
            assert.strictEqual(jobStatus.json.data.jobId, 'job-123');
            assert.deepStrictEqual(jobStatus.json.data.echo, {jobId: 'job-123'});
            const jobCancel = await api(port, 'POST', '/api/v1/jobs/cancel', {body: {jobId: 'job-123'}});
            assert.strictEqual(jobCancel.status, 200, jobCancel.text);
            assert.strictEqual(jobCancel.json.data.status, 'canceling');
            assert.strictEqual(jobCancel.json.data.cancelRequested, true);
            assert.deepStrictEqual(jobCancel.json.data.echo, {jobId: 'job-123'});
            const missingJobStatus = await api(port, 'GET', '/api/v1/jobs/status');
            assert.strictEqual(missingJobStatus.status, 400);
            assert.strictEqual(missingJobStatus.json.error.code, 'INVALID_ARGUMENT');
            const missingJobCancel = await api(port, 'POST', '/api/v1/jobs/cancel', {body: {}});
            assert.strictEqual(missingJobCancel.status, 400);
            assert.strictEqual(missingJobCancel.json.error.code, 'INVALID_ARGUMENT');
            const wrongMethodJobStatus = await api(port, 'POST', '/api/v1/jobs/status', {body: {jobId: 'x'}});
            assert.strictEqual(wrongMethodJobStatus.status, 405);
            assert.strictEqual(wrongMethodJobStatus.headers.get('allow'), 'GET');
            // P1 新增 2 条路由
            const cancelPending = await api(port, 'POST', '/api/v1/player/cancel-pending');
            assert.strictEqual(cancelPending.status, 200, cancelPending.text);
            assert.strictEqual(cancelPending.json.data.cancelledCount, 0);
            assert.deepStrictEqual(cancelPending.json.data.cancelled, []);
            const wait = await api(port, 'GET', '/api/v1/player/wait?sinceRevision=3&timeoutMs=1500');
            assert.strictEqual(wait.status, 200, wait.text);
            assert.deepStrictEqual(wait.json.data.echo, {sinceRevision: 3, timeoutMs: 1500});
            assert.strictEqual(wait.json.data.changed, false);
            assert.strictEqual(wait.json.data.revision, 3);
            const waitDefault = await api(port, 'GET', '/api/v1/player/wait?sinceRevision=0');
            assert.strictEqual(waitDefault.status, 200, waitDefault.text);
            assert.deepStrictEqual(waitDefault.json.data.echo, {sinceRevision: 0});
            const waitBadSince = await api(port, 'GET', '/api/v1/player/wait?sinceRevision=-1');
            assert.strictEqual(waitBadSince.status, 400);
            assert.strictEqual(waitBadSince.json.error.code, 'INVALID_ARGUMENT');
            const waitMissing = await api(port, 'GET', '/api/v1/player/wait');
            assert.strictEqual(waitMissing.status, 400);
            assert.strictEqual(waitMissing.json.error.code, 'INVALID_ARGUMENT');
            const waitBadTimeout = await api(port, 'GET', '/api/v1/player/wait?sinceRevision=1&timeoutMs=25001');
            assert.strictEqual(waitBadTimeout.status, 400);
            assert.strictEqual(waitBadTimeout.json.error.code, 'INVALID_ARGUMENT');

            // P1 B1/B2 新增 8 条路由
            const detailById = await api(port, 'GET', '/api/v1/library/tracks/detail?fileId=id-a');
            assert.strictEqual(detailById.status, 200, detailById.text);
            assert.deepStrictEqual(detailById.json.data.echo, {fileId: 'id-a'});
            const detailByPath = await api(port, 'GET', '/api/v1/library/tracks/detail?filePath=C%3A%5CMusic%5Ca.mp3');
            assert.strictEqual(detailByPath.status, 200, detailByPath.text);
            assert.deepStrictEqual(detailByPath.json.data.echo, {filePath: 'C:\\Music\\a.mp3'});
            const detailMissing = await api(port, 'GET', '/api/v1/library/tracks/detail?fileId=missing');
            assert.strictEqual(detailMissing.status, 404, detailMissing.text);
            assert.strictEqual(detailMissing.json.error.code, 'TRACK_NOT_FOUND');
            const detailEmpty = await api(port, 'GET', '/api/v1/library/tracks/detail');
            assert.strictEqual(detailEmpty.status, 400, detailEmpty.text);
            assert.strictEqual(detailEmpty.json.error.code, 'INVALID_ARGUMENT');

            const createPlaylist = await api(port, 'POST', '/api/v1/library/playlists/create', {
                body: {name: 'New List', description: 'desc'}
            });
            assert.strictEqual(createPlaylist.status, 200, createPlaylist.text);
            assert.deepStrictEqual(createPlaylist.json.data.echo, {name: 'New List', description: 'desc'});
            assert.strictEqual(createPlaylist.json.data.playlist.name, 'New List');
            const createConflict = await api(port, 'POST', '/api/v1/library/playlists/create', {
                body: {name: 'Existing'}
            });
            assert.strictEqual(createConflict.status, 409, createConflict.text);
            assert.strictEqual(createConflict.json.error.code, 'PLAYLIST_NAME_CONFLICT');

            const addToPlaylist = await api(port, 'POST', '/api/v1/library/playlists/add-tracks', {
                body: {playlist: 'List', tracks: ['id-a', 'C:\\Music\\b.mp3']}
            });
            assert.strictEqual(addToPlaylist.status, 200, addToPlaylist.text);
            assert.deepStrictEqual(addToPlaylist.json.data.echo, {playlist: 'List', tracks: ['id-a', 'C:\\Music\\b.mp3']});
            const removeFromPlaylist = await api(port, 'POST', '/api/v1/library/playlists/remove-tracks', {
                body: {playlist: {id: 'pl-1'}, track: 'id-a'}
            });
            assert.strictEqual(removeFromPlaylist.status, 200, removeFromPlaylist.text);
            assert.deepStrictEqual(removeFromPlaylist.json.data.echo, {playlist: {id: 'pl-1'}, track: 'id-a'});
            const renamePlaylist = await api(port, 'POST', '/api/v1/library/playlists/rename', {
                body: {playlist: 'List', newName: 'Renamed'}
            });
            assert.strictEqual(renamePlaylist.status, 200, renamePlaylist.text);
            assert.deepStrictEqual(renamePlaylist.json.data.echo, {playlist: 'List', newName: 'Renamed'});

            const favorites = await api(port, 'GET', '/api/v1/library/favorites?limit=5');
            assert.strictEqual(favorites.status, 200, favorites.text);
            assert.deepStrictEqual(favorites.json.data.echo, {limit: 5});
            const setFavorite = await api(port, 'POST', '/api/v1/library/favorites/set', {
                body: {track: 'id-a', favorite: true}
            });
            assert.strictEqual(setFavorite.status, 200, setFavorite.text);
            assert.deepStrictEqual(setFavorite.json.data.echo, {track: 'id-a', favorite: true});
            const recent = await api(port, 'GET', '/api/v1/library/recent?limit=10');
            assert.strictEqual(recent.status, 200, recent.text);
            assert.deepStrictEqual(recent.json.data.echo, {limit: 10});

            const missingTarget = await api(port, 'POST', '/api/v1/player/queue/jump', {body: {}});
            assert.strictEqual(missingTarget.status, 400);
            assert.strictEqual(missingTarget.json.error.code, 'INVALID_ARGUMENT');
            const missingOperationId = await api(port, 'GET', '/api/v1/player/operation');
            assert.strictEqual(missingOperationId.status, 400);
            assert.strictEqual(missingOperationId.json.error.code, 'INVALID_ARGUMENT');

            const wrongMethod = await api(port, 'GET', '/api/v1/player/play');
            assert.strictEqual(wrongMethod.status, 405);
            assert.strictEqual(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');
            assert.strictEqual(wrongMethod.headers.get('allow'), 'POST');
            const wrongMethodDelete = await api(port, 'DELETE', '/api/v1/player/play');
            assert.strictEqual(wrongMethodDelete.status, 405);
            const wrongMethodPlayTrack = await api(port, 'GET', '/api/v1/player/play-track');
            assert.strictEqual(wrongMethodPlayTrack.status, 405);
            assert.strictEqual(wrongMethodPlayTrack.headers.get('allow'), 'POST');
            const wrongMethodOperation = await api(port, 'POST', '/api/v1/player/operation', {body: {}});
            assert.strictEqual(wrongMethodOperation.status, 405);
            assert.strictEqual(wrongMethodOperation.headers.get('allow'), 'GET');
            const wrongMethodCancel = await api(port, 'GET', '/api/v1/player/cancel-pending');
            assert.strictEqual(wrongMethodCancel.status, 405);
            assert.strictEqual(wrongMethodCancel.headers.get('allow'), 'POST');
            const wrongMethodWait = await api(port, 'POST', '/api/v1/player/wait', {body: {sinceRevision: 0}});
            assert.strictEqual(wrongMethodWait.status, 405);
            assert.strictEqual(wrongMethodWait.headers.get('allow'), 'GET');

            const wrongMethodCreate = await api(port, 'GET', '/api/v1/library/playlists/create');
            assert.strictEqual(wrongMethodCreate.status, 405);
            assert.strictEqual(wrongMethodCreate.headers.get('allow'), 'POST');
            const wrongMethodDetail = await api(port, 'POST', '/api/v1/library/tracks/detail', {body: {fileId: 'id-a'}});
            assert.strictEqual(wrongMethodDetail.status, 405);
            assert.strictEqual(wrongMethodDetail.headers.get('allow'), 'GET');
            const wrongMethodFavSet = await api(port, 'GET', '/api/v1/library/favorites/set');
            assert.strictEqual(wrongMethodFavSet.status, 405);
            assert.strictEqual(wrongMethodFavSet.headers.get('allow'), 'POST');
            const unknownQueue = await api(port, 'GET', '/api/v1/player/queue');
            assert.strictEqual(unknownQueue.status, 404);
            assert.strictEqual(unknownQueue.json.error.code, 'NOT_FOUND');
        } finally {
            started.server.close();
        }
    });

    await test('rest scope: control allowed on control routes, 403 FORBIDDEN on admin-only; admin all allowed; setTokens live rotation', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            for (const [route, body] of [
                ['/api/v1/library/tracks', {paths: ['C:\\Music\\a.mp3']}],
                ['/api/v1/library/folders', {path: 'C:\\Music'}],
                ['/api/v1/analysis/run', {}]
            ]) {
                const denied = await api(port, 'POST', route, {token: TOKENS.control, body});
                assert.strictEqual(denied.status, 403, `control POST ${route}: ${denied.text}`);
                assert.strictEqual(denied.json.ok, false);
                assert.strictEqual(denied.json.error.code, 'FORBIDDEN');
                assert.deepStrictEqual(denied.json.error.details, {requiredScope: 'admin', scope: 'control'});
                assert.strictEqual(denied.headers.get('cache-control'), 'no-store');
                const allowed = await api(port, 'POST', route, {token: TOKENS.admin, body});
                assert.strictEqual(allowed.status, 200, `admin POST ${route}: ${allowed.text}`);
                assert.strictEqual(allowed.json.ok, true);
            }
            for (const [method, route, body] of [
                ['GET', '/api/v1/system', undefined],
                ['GET', '/api/v1/player/state?upcomingLimit=0', undefined],
                ['POST', '/api/v1/player/play-track', {track: 'a'}],
                ['POST', '/api/v1/player/queue/insert-next', {tracks: ['a']}],
                ['POST', '/api/v1/player/queue/jump', {target: 0}],
                ['POST', '/api/v1/player/queue/remove', {target: 0}],
                ['GET', '/api/v1/player/operation?operationId=op-1', undefined],
                ['GET', '/api/v1/jobs/status?jobId=job-1', undefined],
                ['POST', '/api/v1/jobs/cancel', {jobId: 'job-1'}],
                ['POST', '/api/v1/player/cancel-pending', {}],
                ['GET', '/api/v1/player/wait?sinceRevision=0&timeoutMs=0', undefined]
            ]) {
                const normal = await api(port, method, route, {token: TOKENS.control, body});
                assert.strictEqual(normal.status, 200, `control ${method} ${route}: ${normal.status} ${normal.text}`);
                assert.strictEqual(normal.json.ok, true);
            }

            const newControl = 'n'.repeat(43);
            started.server.setTokens({control: newControl, admin: TOKENS.admin});
            assert.strictEqual((await api(port, 'GET', '/api/v1/system', {token: TOKENS.control})).status, 401);
            assert.strictEqual((await api(port, 'GET', '/api/v1/system', {token: newControl})).status, 200);
            assert.strictEqual((await api(port, 'POST', '/api/v1/analysis/run', {token: newControl, body: {}})).status, 403);
            assert.strictEqual((await api(port, 'POST', '/api/v1/analysis/run', {token: TOKENS.admin, body: {}})).status, 200);
        } finally {
            started.server.close();
        }
    });

    await test('grace: old token authenticates during grace with headers (REST+MCP), expires to 401; setTokens applies/clears grace', async () => {
        let nowMs = Date.parse('2026-12-30T12:00:00.000Z');
        const oldControl = 'o'.repeat(43);
        const oldAdmin = 'p'.repeat(43);
        const newControl = 'n'.repeat(43);
        const newAdmin = 'm'.repeat(43);
        const registry = new ToolRegistry();
        registerFakeTools(registry, ToolError);
        const server = new AgentApiServer({
            registry,
            tokens: {control: newControl, admin: newAdmin},
            grace: {
                control: {token: oldControl, rotatedAt: '2026-12-30T11:59:00.000Z', expiresAt: '2026-12-30T12:05:00.000Z'},
                admin: {token: oldAdmin, rotatedAt: '2026-12-30T11:59:00.000Z', expiresAt: '2026-12-30T12:10:00.000Z'}
            },
            now: () => new Date(nowMs),
            appVersion: APP_VERSION,
            logger: () => {}
        });
        const port = await server.listen(0);
        try {
            const control = await api(port, 'GET', '/api/v1/system', {token: oldControl});
            assert.strictEqual(control.status, 200, control.text);
            assert.strictEqual(control.json.ok, true);
            assert.strictEqual(control.headers.get('x-agent-token-grace-remaining-seconds'), '300');
            assert.strictEqual(control.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:05:00.000Z');
            assert.strictEqual(control.headers.get('cache-control'), 'no-store');

            // 旧管理令牌调用管理专属工具在宽限期内仍可用，并带 600 秒响应头
            const admin = await api(port, 'POST', '/api/v1/analysis/run', {token: oldAdmin, body: {}});
            assert.strictEqual(admin.status, 200, admin.text);
            assert.strictEqual(admin.headers.get('x-agent-token-grace-remaining-seconds'), '600');
            assert.strictEqual(admin.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:10:00.000Z');

            // MCP 握手同样带响应头（旧控制令牌 → 仍为 control scope）
            const mcpInit = await api(port, 'POST', '/mcp', {
                token: oldControl,
                body: {
                    jsonrpc: '2.0', id: 1, method: 'initialize',
                    params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'grace-protocol', version: '1'}}
                }
            });
            assert.strictEqual(mcpInit.status, 200, mcpInit.text);
            assert.strictEqual(mcpInit.headers.get('x-agent-token-grace-remaining-seconds'), '300');
            assert.strictEqual(mcpInit.headers.get('x-agent-token-grace-expires-at'), '2026-12-30T12:05:00.000Z');
            const sessionId = mcpInit.headers.get('mcp-session-id');
            assert.ok(sessionId);
            const list = await api(port, 'POST', '/mcp', {
                token: oldControl,
                headers: {'Mcp-Session-Id': sessionId},
                body: {jsonrpc: '2.0', id: 2, method: 'tools/list'}
            });
            assert.strictEqual(list.status, 200, list.text);
            assert.strictEqual(list.json.result.tools.length, 34, 'old control token keeps control scope');
            assert.strictEqual(list.headers.get('x-agent-token-grace-remaining-seconds'), '300');

            // 当前令牌无宽限响应头
            const fresh = await api(port, 'GET', '/api/v1/system', {token: newControl});
            assert.strictEqual(fresh.status, 200);
            assert.strictEqual(fresh.headers.get('x-agent-token-grace-remaining-seconds'), null);
            assert.strictEqual(fresh.headers.get('x-agent-token-grace-expires-at'), null);

            // 到期后旧令牌严格 401（无宽限响应头）；另一 scope 仍有效
            nowMs = Date.parse('2026-12-30T12:05:00.000Z');
            const expired = await api(port, 'GET', '/api/v1/system', {token: oldControl});
            assert.strictEqual(expired.status, 401);
            assert.strictEqual(expired.headers.get('x-agent-token-grace-remaining-seconds'), null);
            assert.strictEqual(expired.headers.get('x-agent-token-grace-expires-at'), null);
            const expiredMcp = await api(port, 'POST', '/mcp', {
                token: oldControl,
                headers: {'Mcp-Session-Id': sessionId},
                body: {jsonrpc: '2.0', id: 3, method: 'tools/list'}
            });
            assert.strictEqual(expiredMcp.status, 401);
            assert.strictEqual((await api(port, 'GET', '/api/v1/system', {token: oldAdmin})).status, 200);

            // setTokens 带 grace：新轮换的旧令牌生效；不带 grace：旧宽限清空
            server.setTokens({control: newControl, admin: newAdmin}, {
                control: {token: oldControl, rotatedAt: '2026-12-30T12:00:00.000Z', expiresAt: '2026-12-30T12:06:00.000Z'}
            });
            const activeGrace = await api(port, 'GET', '/api/v1/system', {token: oldControl});
            assert.strictEqual(activeGrace.status, 200);
            assert.strictEqual(activeGrace.headers.get('x-agent-token-grace-remaining-seconds'), '60');
            server.setTokens({control: newControl, admin: newAdmin});
            assert.strictEqual((await api(port, 'GET', '/api/v1/system', {token: oldControl})).status, 401);
            assert.strictEqual((await api(port, 'GET', '/api/v1/system', {token: newControl})).status, 200);
        } finally {
            server.close();
        }
    });

    await test('rest: error codes map to HTTP status; internal error does not leak stack', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const cases = [
                {path: '/api/v1/library/tracks?bogus=1', status: 400, code: 'INVALID_ARGUMENT'},
                {path: '/api/v1/library/tracks?limit=0', status: 400, code: 'INVALID_ARGUMENT'},
                {path: '/api/v1/library/tracks?math=NaN', status: 400, code: 'INVALID_ARGUMENT'},
                {path: '/api/v1/library/similar?seed=x&k=0', status: 400, code: 'INVALID_ARGUMENT'},
                {path: '/api/v1/library/similar?k=5', status: 400, code: 'INVALID_ARGUMENT'},
                {path: '/api/v1/library/similar?seed=missing', status: 404, code: 'TRACK_NOT_FOUND'},
                {path: '/api/v1/library/playlists/lookup?name=missing', status: 404, code: 'PLAYLIST_NOT_FOUND'},
                {path: '/api/v1/library/tracks?text=ambiguous', status: 409, code: 'PLAYLIST_AMBIGUOUS'},
                {path: '/api/v1/library/tracks?text=queue-empty', status: 409, code: 'QUEUE_EMPTY'},
                {path: '/api/v1/library/tracks?text=cancelled', status: 409, code: 'CANCELLED'},
                {path: '/api/v1/library/tracks?text=not-ready', status: 503, code: 'RENDERER_UNAVAILABLE'},
                {path: '/api/v1/library/tracks?text=timeout', status: 504, code: 'TIMEOUT'},
                {path: '/api/v1/library/tracks?text=fail-internal', status: 500, code: 'INTERNAL'}
            ];
            for (const item of cases) {
                const response = await api(port, 'GET', item.path);
                assert.strictEqual(response.status, item.status, `${item.path} status ${response.status}: ${response.text}`);
                assert.strictEqual(response.json.ok, false);
                assert.strictEqual(response.json.error.code, item.code, item.path);
                if (item.status === 503) assert.strictEqual(response.headers.get('retry-after'), '1');
                if (item.code === 'INTERNAL') {
                    assert.ok(!response.text.includes('boom secret'));
                    assert.ok(!response.text.includes('at '));
                }
                assert.strictEqual(response.headers.get('cache-control'), 'no-store');
            }

            const badBodySchema = await api(port, 'POST', '/api/v1/library/tracks', {body: {paths: 'not-array'}});
            assert.strictEqual(badBodySchema.status, 400);
            assert.strictEqual(badBodySchema.json.error.code, 'INVALID_ARGUMENT');

            // 与 RestRouter.httpStatusForToolError 一致：TRACK_NOT_FOUND → 404
            const trackNotFound = await api(port, 'POST', '/api/v1/player/playlist', {
                body: {tracks: ['fail']}
            });
            assert.strictEqual(trackNotFound.status, 404);
            assert.strictEqual(trackNotFound.json.error.code, 'TRACK_NOT_FOUND');
            assert.deepStrictEqual(trackNotFound.json.error.details, {unresolved: ['fail']});

            const missingRequired = await api(port, 'POST', '/api/v1/player/seek', {body: {}});
            assert.strictEqual(missingRequired.status, 400);
            assert.strictEqual(missingRequired.json.error.code, 'INVALID_ARGUMENT');

            const unknownRoute = await api(port, 'GET', '/api/v1/nope');
            assert.strictEqual(unknownRoute.status, 404);
            assert.strictEqual(unknownRoute.json.error.code, 'NOT_FOUND');
            const unknownPost = await api(port, 'POST', '/api/v1/player/nope', {body: {}});
            assert.strictEqual(unknownPost.status, 404);
        } finally {
            started.server.close();
        }
    });

    await test('rest: clientRequestId idempotency replay/conflict and invalid ids', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            resetCounts();
            const first = await api(port, 'POST', '/api/v1/player/seek', {
                body: {position: 3, clientRequestId: 'rest-idem-1'}
            });
            assert.strictEqual(first.status, 200, first.text);
            assert.deepStrictEqual(first.json.data.echo, {position: 3}, 'clientRequestId must not reach handler');
            assert.strictEqual(countOf('playback_seek'), 1);

            const replay = await api(port, 'POST', '/api/v1/player/seek', {
                body: {position: 3, clientRequestId: 'rest-idem-1'}
            });
            assert.strictEqual(replay.status, 200);
            assert.deepStrictEqual(replay.json, first.json);
            assert.strictEqual(countOf('playback_seek'), 1, 'replay must not re-execute handler');

            const conflict = await api(port, 'POST', '/api/v1/player/seek', {
                body: {position: 4, clientRequestId: 'rest-idem-1'}
            });
            assert.strictEqual(conflict.status, 400);
            assert.strictEqual(conflict.json.error.code, 'INVALID_ARGUMENT');
            assert.strictEqual(conflict.json.error.details.reason, 'IDEMPOTENCY_KEY_CONFLICT');
            assert.strictEqual(countOf('playback_seek'), 1);

            const freshKey = await api(port, 'POST', '/api/v1/player/seek', {
                body: {position: 4, clientRequestId: 'rest-idem-2'}
            });
            assert.strictEqual(freshKey.status, 200);
            assert.deepStrictEqual(freshKey.json.data.echo, {position: 4});
            assert.strictEqual(countOf('playback_seek'), 2);

            // 读工具不缓存
            await api(port, 'GET', '/api/v1/system');
            await api(port, 'GET', '/api/v1/system');
            assert.strictEqual(countOf('system_info'), 2);

            // 非法 clientRequestId → 400 INVALID_ARGUMENT
            for (const bad of ['', 'x'.repeat(129), 123, null]) {
                const response = await api(port, 'POST', '/api/v1/player/seek', {
                    body: {position: 5, clientRequestId: bad}
                });
                assert.strictEqual(response.status, 400, `bad clientRequestId ${String(bad)}`);
                assert.strictEqual(response.json.error.code, 'INVALID_ARGUMENT');
            }
            assert.strictEqual(countOf('playback_seek'), 2, 'invalid clientRequestId must not execute handler');
        } finally {
            started.server.close();
        }
    });

    await test('rest: malformed JSON / wrong content-type / non-object JSON / oversize body', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const badJson = await api(port, 'POST', '/api/v1/player/seek', {rawBody: '{"position":'});
            assert.strictEqual(badJson.status, 400);
            assert.strictEqual(badJson.json.error.code, 'INVALID_ARGUMENT');

            const wrongType = await api(port, 'POST', '/api/v1/player/seek', {
                headers: {'Content-Type': 'text/plain'},
                rawBody: '{"position": 1}'
            });
            assert.strictEqual(wrongType.status, 415);
            assert.strictEqual(wrongType.json.error.code, 'INVALID_ARGUMENT');

            const notObject = await api(port, 'POST', '/api/v1/player/seek', {rawBody: '[1,2]'});
            assert.strictEqual(notObject.status, 400);
            assert.strictEqual(notObject.json.error.code, 'INVALID_ARGUMENT');

            const noBody = await api(port, 'POST', '/api/v1/player/play', {headers: {'Content-Type': 'application/json'}});
            assert.strictEqual(noBody.status, 200);

            const huge = 'x'.repeat(1024 * 1024 + 16);
            const tooLarge = await api(port, 'POST', '/api/v1/library/tracks', {rawBody: huge});
            assert.strictEqual(tooLarge.status, 413);
            assert.strictEqual(tooLarge.json.error.code, 'INVALID_ARGUMENT');
            assert.strictEqual(tooLarge.headers.get('cache-control'), 'no-store');

            const tooLargeMcp = await api(port, 'POST', '/mcp', {rawBody: huge});
            assert.strictEqual(tooLargeMcp.status, 413);
            assert.strictEqual(tooLargeMcp.json.error.code, -32600);

            // 服务在 413 之后仍正常可用
            const after = await api(port, 'GET', '/api/v1/system');
            assert.strictEqual(after.status, 200);
        } finally {
            started.server.close();
        }
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
})();
