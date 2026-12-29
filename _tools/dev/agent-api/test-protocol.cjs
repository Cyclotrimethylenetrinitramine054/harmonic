'use strict';

/**
 * Agent API 协议层测试：AgentApiServer / AgentAuth / McpHandler / RestRouter（假 executor，纯 Node，无 Electron）。
 * 依赖：先由 run-tests.cjs 把主进程编译到 temp/agent-api-w5/build（或设置 AGENT_API_BUILD_DIR）。
 * 运行：node _tools/dev/agent-api/test-protocol.cjs
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const {agentModule} = require(path.join(__dirname, '_paths.cjs'));
const {EXPECTED_TOOL_NAMES, APP_VERSION, registerFakeTools} = require(path.join(__dirname, 'fake-tools.cjs'));

const {ToolRegistry, ToolError, TOOL_DEFINITIONS} = agentModule('ToolRegistry');
const {AgentApiServer} = agentModule('AgentApiServer');
const {McpHandler} = agentModule('McpHandler');

const TOKEN = 'w1-test-token-0123456789abcdefghijklmnopqrstu';

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (error) {
        failed++;
        console.error(`FAIL  ${name}\n      ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n      ') : error}`);
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function startServer(options = {}) {
    const registry = options.registry ?? new ToolRegistry();
    if (!options.registry) registerFakeTools(registry, ToolError);
    const server = new AgentApiServer({
        registry,
        token: options.token ?? TOKEN,
        appVersion: APP_VERSION,
        mcpHandler: options.mcpHandler,
        logger: () => {}
    });
    const port = await server.listen(0);
    return {server, registry, port, base: `http://127.0.0.1:${port}`};
}

async function api(port, method, pathname, options = {}) {
    const headers = {...(options.headers ?? {})};
    const token = options.token === undefined ? TOKEN : options.token;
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

async function initialize(port, protocolVersion = '2025-11-25') {
    const response = await mcp(port, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {protocolVersion, capabilities: {}, clientInfo: {name: 'w1-test', version: '1.0'}}
    });
    assert.strictEqual(response.status, 200, `initialize status ${response.status}: ${response.text}`);
    const sessionId = response.headers.get('mcp-session-id');
    assert.ok(sessionId, 'initialize must return Mcp-Session-Id');
    return {response, sessionId};
}

(async () => {
    // ---------------------------------------------------------------- 端口/生命周期
    await test('server: port conflict surfaces EADDRINUSE; listen(0) fallback works; close frees port', async () => {
        const first = await startServer();
        const registry = new ToolRegistry();
        registerFakeTools(registry, ToolError);
        const secondServer = new AgentApiServer({registry, token: TOKEN, appVersion: APP_VERSION, logger: () => {}});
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
        const third = new AgentApiServer({registry: thirdRegistry, token: TOKEN, appVersion: APP_VERSION, logger: () => {}});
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
                headers: {Host: 'evil.example', Authorization: `Bearer ${TOKEN}`}
            });
            assert.strictEqual(badHost.status, 403);
            assert.strictEqual(badHost.json.error.code, 'FORBIDDEN');
            assert.strictEqual(badHost.headers['cache-control'], 'no-store');

            const withOrigin = await rawRequest(started.port, {
                path: '/api/v1/system',
                headers: {
                    Host: `127.0.0.1:${started.port}`,
                    Origin: 'http://127.0.0.1:7152',
                    Authorization: `Bearer ${TOKEN}`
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
            assert.deepStrictEqual(unknown.response.json.result.serverInfo, {name: 'harmonic', version: APP_VERSION});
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

    await test('mcp: session enforcement, notification 202, ping, tools/list (19) and protocol header', async () => {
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
            assert.strictEqual(TOOL_DEFINITIONS.length, 19);
            assert.strictEqual(tools.length, 19);
            assert.deepStrictEqual(tools.map(tool => tool.name), EXPECTED_TOOL_NAMES);
            assert.deepStrictEqual(started.registry.list().map(tool => tool.name), EXPECTED_TOOL_NAMES);
            for (const tool of tools) {
                assert.strictEqual(tool.inputSchema.type, 'object');
                assert.ok(tool.description.length > 0);
                assert.ok(tool.annotations && typeof tool.annotations === 'object');
            }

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
            token: TOKEN,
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
    await test('rest: all 19 routes map to tools with query coercion and body passthrough', async () => {
        const started = await startServer();
        const port = started.port;
        try {
            const system = await api(port, 'GET', '/api/v1/system');
            assert.strictEqual(system.status, 200);
            assert.strictEqual(system.json.ok, true);
            assert.strictEqual(system.json.data.version, APP_VERSION);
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

            const wrongMethod = await api(port, 'GET', '/api/v1/player/play');
            assert.strictEqual(wrongMethod.status, 405);
            assert.strictEqual(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');
            assert.strictEqual(wrongMethod.headers.get('allow'), 'POST');
            const wrongMethodDelete = await api(port, 'DELETE', '/api/v1/player/play');
            assert.strictEqual(wrongMethodDelete.status, 405);
        } finally {
            started.server.close();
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
                {path: '/api/v1/library/playlists/lookup?name=missing', status: 404, code: 'PLAYLIST_NOT_FOUND'},
                {path: '/api/v1/library/tracks?text=ambiguous', status: 409, code: 'PLAYLIST_AMBIGUOUS'},
                {path: '/api/v1/library/tracks?text=queue-empty', status: 409, code: 'QUEUE_EMPTY'},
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

            // 与 RestRouter.httpStatusForToolError 一致：TRACK_NOT_FOUND → 404（docs/34 §5）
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
