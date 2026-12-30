/**
 * 可选验收（P0）：用 DSH 安装的 @modelcontextprotocol/client v2.2.0（Electron ASAR 内）连接临时 AgentApiServer。
 *
 * 目的：验证 DSH 实际使用的客户端配置 versionNegotiation:{mode:'auto'} 会先以 2026-07-28 发起
 * server/discover 探测，被本服务（仅支持 2025-06-18 / 2025-11-25）以 400 拒绝后，自动回退 legacy
 * 并完成 initialize → tools/list(admin 37 / control 34) → tools/call（含 FORBIDDEN 与 P1 新工具）→ session 清理。
 *
 * 运行（必须用 DSH 的 Electron 以 Node 模式；run-tests.cjs 会自动这样做）：
 *   ELECTRON_RUN_AS_NODE=1 "E:/DSH_D/DeepSeek Harness.exe" _tools/dev/agent-api/test-dsh-client.mjs
 * 可用环境变量 DSH_ELECTRON_EXE / DSH_MCP_CLIENT_ENTRY 覆盖默认路径。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const require = createRequire(import.meta.url);
const {APP_ROOT, agentModule} = require('./_paths.cjs');
const {
    EXPECTED_TOOL_NAMES,
    CONTROL_TOOL_NAMES,
    ADMIN_ONLY_TOOL_NAMES,
    APP_VERSION,
    registerFakeTools
} = require('./fake-tools.cjs');

if (!process.versions.electron) {
    console.error('此脚本需要 DSH 的 Electron 以 ELECTRON_RUN_AS_NODE=1 运行（ASAR 内的 @modelcontextprotocol/client v2.2.0 只有 Electron 能加载）。');
    process.exit(2);
}

const clientEntry = process.env.DSH_MCP_CLIENT_ENTRY
    || 'E:/DSH_D/resources/app.asar/dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs';
if (!fs.existsSync(clientEntry)) {
    console.error(`未找到 DSH 的 MCP client：${clientEntry}（可用 DSH_MCP_CLIENT_ENTRY 覆盖）`);
    process.exit(2);
}

const {Client, StreamableHTTPClientTransport} = await import(pathToFileURL(clientEntry).href);

const {ToolRegistry, ToolError} = agentModule('ToolRegistry');
const {AgentApiServer} = agentModule('AgentApiServer');

const TOKENS = {
    control: crypto.randomBytes(32).toString('base64url'),
    admin: crypto.randomBytes(32).toString('base64url')
};
const proxyEnv = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const savedProxy = Object.fromEntries(proxyEnv.map(key => [key, process.env[key]]));
for (const key of proxyEnv) delete process.env[key];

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

function parseToolResult(result) {
    const textBlock = (result.content ?? []).find(item => item.type === 'text');
    assert.ok(textBlock, 'tools/call 结果应包含 text 内容');
    return JSON.parse(textBlock.text);
}

function assertToolShape(tools) {
    for (const tool of tools) {
        assert.equal(Object.prototype.hasOwnProperty.call(tool, 'requiredScope'), false, `${tool.name} 不应暴露 requiredScope`);
        assert.deepEqual(Object.keys(tool).sort(), ['annotations', 'description', 'inputSchema', 'name'], `${tool.name} 字段`);
        assert.equal(tool.inputSchema?.type, 'object');
        assert.ok(typeof tool.description === 'string' && tool.description.length > 0);
    }
}

const registry = new ToolRegistry();
registerFakeTools(registry, ToolError);
const logLines = [];
const server = new AgentApiServer({
    registry,
    tokens: TOKENS,
    appVersion: APP_VERSION,
    logger: line => logLines.push(line)
});
const port = await server.listen(0);
const baseUrl = `http://127.0.0.1:${port}`;
const mcpUrl = new URL(`${baseUrl}/mcp`);
console.log(`临时 AgentApiServer: ${mcpUrl.href}（端口 ${port}，双令牌随机生成）`);

const requests = [];
const originalFetch = globalThis.fetch;
const instrumentedFetch = async (input, init = {}) => {
    const method = init.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const authHeader = headers.get('authorization');
    const which = authHeader === `Bearer ${TOKENS.admin}` ? 'admin'
        : authHeader === `Bearer ${TOKENS.control}` ? 'control' : 'other';
    let rpcMethod = null;
    let bodyProtocolVersion = null;
    if (typeof init.body === 'string') {
        try {
            const parsed = JSON.parse(init.body);
            rpcMethod = parsed.method ?? null;
            bodyProtocolVersion = parsed.params?.protocolVersion ?? null;
        } catch {
            /* 非 JSON body */
        }
    }
    const entry = {
        which,
        method,
        rpcMethod,
        protocolHeader: headers.get('mcp-protocol-version'),
        bodyProtocolVersion,
        hasSession: headers.has('mcp-session-id'),
        authOk: which !== 'other'
    };
    requests.push(entry);
    const response = await originalFetch(input, init);
    entry.status = response.status;
    return response;
};

function makeTransport(token) {
    return new StreamableHTTPClientTransport(mcpUrl, {
        fetch: instrumentedFetch,
        requestInit: {headers: {Authorization: `Bearer ${token}`}}
    });
}

function makeClient(label) {
    return new Client(
        {name: `dsh-mcp-client-p0-${label}`, version: '0.0.1'},
        {capabilities: {}, versionNegotiation: {mode: 'auto'}}
    );
}

const adminTransport = makeTransport(TOKENS.admin);
const adminClient = makeClient('admin');
const controlTransport = makeTransport(TOKENS.control);
const controlClient = makeClient('control');
let adminConnected = false;
let adminTerminated = false;
let controlConnected = false;
let controlTerminated = false;

try {
    await test('DSH client 2.2.0：admin 先探测 2026-07-28（server/discover），400 后自动回退 legacy 握手', async () => {
        await adminClient.connect(adminTransport);
        adminConnected = true;
        assert.match(adminTransport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/);
        assert.ok(requests.length >= 3, `至少应有 discover 探测 + initialize + notifications/initialized，实际 ${requests.length}`);

        const probe = requests[0];
        assert.equal(probe.which, 'admin');
        assert.equal(probe.method, 'POST');
        assert.equal(probe.rpcMethod, 'server/discover', `首个请求应为 server/discover，实际 ${JSON.stringify(requests.slice(0, 3))}`);
        assert.match(probe.protocolHeader ?? '', /^2026-/, `探测请求应带 2026-* 协议头，实际 ${String(probe.protocolHeader)}`);
        assert.equal(probe.status, 400, '服务端应拒绝不支持的 2026-* 协议头（400）');
        assert.equal(probe.hasSession, false, '探测阶段不应带 session');

        const initialize = requests.find(item => item.which === 'admin' && item.rpcMethod === 'initialize');
        assert.ok(initialize, '回退后应发送 legacy initialize');
        assert.ok(
            ['2025-06-18', '2025-11-25'].includes(initialize.bodyProtocolVersion),
            `legacy initialize 协商版本应在支持列表内，实际 ${String(initialize.bodyProtocolVersion)}`
        );
        assert.equal(initialize.status, 200);
        assert.ok(['2025-06-18', '2025-11-25'].includes(adminTransport.protocolVersion));

        assert.deepEqual(adminClient.getServerVersion(), {name: 'harmonic', version: APP_VERSION});
        assert.deepEqual(adminClient.getServerCapabilities(), {tools: {listChanged: false}});
        console.log(`      探测请求：${probe.method} ${probe.rpcMethod} MCP-Protocol-Version=${probe.protocolHeader} → HTTP ${probe.status}`);
        console.log(`      回退握手：initialize protocolVersion=${initialize.bodyProtocolVersion} → HTTP ${initialize.status}，session=${adminTransport.sessionId.slice(0, 8)}…`);
    });

    await test('DSH client 2.2.0：admin tools/list 37 个工具，名字与 ToolRegistry 一致且不含 requiredScope', async () => {
        const listed = await adminClient.listTools();
        assert.equal(listed.tools.length, 37);
        const names = listed.tools.map(tool => tool.name);
        assert.deepEqual(names, EXPECTED_TOOL_NAMES);
        assert.deepEqual(names, registry.list().map(tool => tool.name));
        assertToolShape(listed.tools);
    });

    await test('DSH client 2.2.0：admin tools/call 成功（含新工具）/ 错参 / 业务错误 isError', async () => {
        const ok = await adminClient.callTool({name: 'system_info', arguments: {}});
        assert.ok(!ok.isError, 'system_info 不应返回 isError');
        const okPayload = parseToolResult(ok);
        assert.equal(okPayload.ok, true);
        assert.equal(okPayload.data.version, APP_VERSION);

        const play = await adminClient.callTool({name: 'playlist_play', arguments: {tracks: ['id-a'], mode: 'sequence'}});
        assert.ok(!play.isError);
        const playPayload = parseToolResult(play);
        assert.equal(playPayload.ok, true);
        assert.equal(playPayload.data.state, 'playing');
        assert.equal(playPayload.data.queueMode, 'replace');
        assert.equal(playPayload.data.operationId, 'op-fake-1');
        assert.deepEqual(playPayload.data.echo, {tracks: ['id-a'], mode: 'sequence'});

        const playTrack = await adminClient.callTool({name: 'playback_play_track', arguments: {track: 'id-a'}});
        assert.ok(!playTrack.isError);
        const trackPayload = parseToolResult(playTrack);
        assert.equal(trackPayload.ok, true);
        assert.equal(trackPayload.data.queueMode, 'insertNext');
        assert.deepEqual(trackPayload.data.echo, {track: 'id-a'});

        const bad = await adminClient.callTool({name: 'playback_seek', arguments: {position: 'bad'}});
        assert.equal(bad.isError, true);
        assert.equal(parseToolResult(bad).error.code, 'INVALID_ARGUMENT');

        const business = await adminClient.callTool({name: 'playlist_play', arguments: {tracks: ['fail']}});
        assert.equal(business.isError, true);
        assert.equal(parseToolResult(business).error.code, 'TRACK_NOT_FOUND');

        const op = await adminClient.callTool({name: 'playback_get_operation', arguments: {operationId: 'op-1'}});
        assert.ok(!op.isError);
        assert.equal(parseToolResult(op).data.status, 'completed');

        const wait = await adminClient.callTool({
            name: 'playback_wait_for_change', arguments: {sinceRevision: 2, timeoutMs: 0}
        });
        assert.ok(!wait.isError);
        assert.equal(parseToolResult(wait).data.changed, false);

        const cancel = await adminClient.callTool({name: 'playback_cancel_pending', arguments: {}});
        assert.ok(!cancel.isError);
        assert.equal(parseToolResult(cancel).data.cancelledCount, 0);
    });

    await test('DSH client 2.2.0：control 独立连接 tools/list 34；admin-only 工具 isError+FORBIDDEN；控制类工具可用', async () => {
        await controlClient.connect(controlTransport);
        controlConnected = true;
        assert.match(controlTransport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/);
        assert.notEqual(controlTransport.sessionId, adminTransport.sessionId);

        const controlProbe = requests.find(item => item.which === 'control' && item.rpcMethod === 'server/discover');
        assert.ok(controlProbe, 'control 连接也应先发送 server/discover 探测');
        assert.match(controlProbe.protocolHeader ?? '', /^2026-/);
        assert.equal(controlProbe.status, 400);
        const controlInit = requests.find(item => item.which === 'control' && item.rpcMethod === 'initialize');
        assert.ok(controlInit && controlInit.status === 200, 'control 连接应回退 legacy initialize');
        assert.ok(['2025-06-18', '2025-11-25'].includes(controlInit.bodyProtocolVersion));

        const listed = await controlClient.listTools();
        assert.equal(listed.tools.length, 34);
        const names = listed.tools.map(tool => tool.name);
        assert.deepEqual(names, CONTROL_TOOL_NAMES);
        for (const adminTool of ADMIN_ONLY_TOOL_NAMES) {
            assert.ok(!names.includes(adminTool), `${adminTool} 不应出现在 control 工具列表`);
        }
        assertToolShape(listed.tools);

        const adminArgs = {
            library_add_tracks: {paths: ['C:\\Music\\a.mp3']},
            library_add_folder: {path: 'C:\\Music'},
            analysis_run: {}
        };
        for (const adminTool of ADMIN_ONLY_TOOL_NAMES) {
            const denied = await controlClient.callTool({name: adminTool, arguments: adminArgs[adminTool]});
            assert.equal(denied.isError, true, `${adminTool} 应被 control 拒绝`);
            const payload = parseToolResult(denied);
            assert.equal(payload.ok, false);
            assert.equal(payload.error.code, 'FORBIDDEN');
            assert.deepEqual(payload.error.details, {requiredScope: 'admin', scope: 'control'});
        }

        const playTrack = await controlClient.callTool({name: 'playback_play_track', arguments: {track: 'id-a'}});
        assert.ok(!playTrack.isError);
        assert.equal(parseToolResult(playTrack).data.queueMode, 'insertNext');

        const jump = await controlClient.callTool({name: 'playback_jump_to', arguments: {target: 0}});
        assert.ok(!jump.isError);
        assert.deepEqual(parseToolResult(jump).data.echo, {target: 0});

        const jobStatus = await controlClient.callTool({name: 'job_status', arguments: {jobId: 'job-1'}});
        assert.ok(!jobStatus.isError);
        assert.equal(parseToolResult(jobStatus).data.jobId, 'job-1');
        const wait = await controlClient.callTool({
            name: 'playback_wait_for_change', arguments: {sinceRevision: 0, timeoutMs: 0}
        });
        assert.ok(!wait.isError);
        assert.equal(parseToolResult(wait).data.echo.sinceRevision, 0);

        const cancel = await controlClient.callTool({name: 'playback_cancel_pending', arguments: {}});
        assert.ok(!cancel.isError);
        assert.equal(parseToolResult(cancel).data.cancelledCount, 0);

        const favorites = await controlClient.callTool({name: 'library_get_favorites', arguments: {limit: 5}});
        assert.ok(!favorites.isError);
        assert.deepEqual(parseToolResult(favorites).data.echo, {limit: 5});
    });

    await test('E1：设置页生成的 DSH YAML 配置片段（解析后）可直接连接并使用控制令牌', async () => {
        const ts = require(path.join(APP_ROOT, 'node_modules', 'typescript'));
        const yaml = require(path.join(APP_ROOT, 'node_modules', 'js-yaml'));
        const sourcePath = path.join(
            APP_ROOT, 'src', 'renderer', 'src', 'features', 'settings', 'service', 'AgentApiClientConfig.ts'
        );
        const source = fs.readFileSync(sourcePath, 'utf8');
        const compiled = ts.transpileModule(source, {
            compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
            fileName: sourcePath
        }).outputText;
        const moduleShim = {exports: {}};
        new Function('exports', 'require', 'module', '__filename', '__dirname', compiled)(
            moduleShim.exports, require, moduleShim, sourcePath, path.dirname(sourcePath)
        );
        const {buildDshConfigYaml} = moduleShim.exports;
        const configText = buildDshConfigYaml({
            mcpUrl: mcpUrl.href,
            controlToken: TOKENS.control,
            adminToken: TOKENS.admin
        }, 'control');
        const parsed = yaml.load(configText);
        assert.ok(Array.isArray(parsed) && parsed.length === 1, 'YAML should parse to a single list entry');
        const entry = parsed[0];
        assert.equal(entry.id, 'mcp-harmonic');
        assert.equal(entry.name, '@deepseek-ai/dsh-mcp-client');
        assert.equal(entry.config.serverName, 'harmonic');
        assert.equal(entry.config.transport, 'streamable-http');
        assert.equal(entry.config.url, mcpUrl.href);
        assert.equal(entry.config.headers.Authorization, `Bearer ${TOKENS.control}`);
        assert.ok(entry.config.toolCallTimeoutMs > 25000);
        assert.equal(entry.config.failOnStartupError, false);

        // 直接使用片段里的 url + headers 构造 DSH 实际客户端 transport
        const yamlTransport = new StreamableHTTPClientTransport(new URL(entry.config.url), {
            fetch: instrumentedFetch,
            requestInit: {headers: entry.config.headers}
        });
        const yamlClient = makeClient('yaml-control');
        let connected = false;
        let terminated = false;
        try {
            await yamlClient.connect(yamlTransport);
            connected = true;
            const listed = await yamlClient.listTools();
            assert.equal(listed.tools.length, 34, 'control token from YAML sees 34 tools');
            const call = await yamlClient.callTool({name: 'system_info', arguments: {}});
            assert.ok(!call.isError);
            assert.equal(parseToolResult(call).ok, true);
            await yamlTransport.terminateSession();
            terminated = true;
        } finally {
            if (connected && !terminated) {
                try {
                    await yamlTransport.terminateSession();
                } catch {
                    /* 忽略清理异常 */
                }
            }
            try {
                await yamlClient.close();
            } catch {
                /* 忽略清理异常 */
            }
            try {
                await yamlTransport.close();
            } catch {
                /* 忽略清理异常 */
            }
        }
    });

    await test('DSH client 2.2.0：DELETE（terminateSession）清理两个会话，旧 session 返回 404', async () => {
        for (const [transport, token, label] of [
            [adminTransport, TOKENS.admin, 'admin'],
            [controlTransport, TOKENS.control, 'control']
        ]) {
            const oldSessionId = transport.sessionId;
            assert.ok(oldSessionId);
            await transport.terminateSession();
            if (label === 'admin') adminTerminated = true;
            else controlTerminated = true;
            assert.equal(transport.sessionId, undefined);
            const ping = await originalFetch(`${baseUrl}/mcp`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Mcp-Session-Id': oldSessionId
                },
                body: JSON.stringify({jsonrpc: '2.0', id: 77, method: 'ping'})
            });
            assert.equal(ping.status, 404);
            const body = await ping.json();
            assert.equal(body.error.code, -32001);
        }
    });
} finally {
    for (const [transport, wasConnected, wasTerminated] of [
        [adminTransport, adminConnected, adminTerminated],
        [controlTransport, controlConnected, controlTerminated]
    ]) {
        if (wasConnected && !wasTerminated) {
            try {
                await transport.terminateSession();
            } catch {
                /* 忽略清理异常 */
            }
        }
    }
    for (const client of [adminClient, controlClient]) {
        try {
            await client.close();
        } catch {
            /* 忽略清理异常 */
        }
    }
    for (const transport of [adminTransport, controlTransport]) {
        try {
            await transport.close();
        } catch {
            /* 忽略清理异常 */
        }
    }
    server.close();
    for (const key of proxyEnv) {
        if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key];
    }
    assert.equal(server.isRunning, false);
    assert.ok(requests.length > 0 && requests.every(item => item.authOk), '每个请求都必须带正确 Authorization 头（admin 或 control）');
    assert.ok(logLines.length > 0);
    assert.ok(logLines.every(line => !line.includes(TOKENS.admin) && !line.includes(TOKENS.control)), '请求日志不得包含令牌');
}

console.log(`\n请求序列：${requests.map(item => `${item.which}:${item.rpcMethod ?? item.method}${item.protocolHeader ? `[${item.protocolHeader}]` : ''}→${item.status}`).join(' | ')}`);
console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
