/**
 * 可选验收：用 DSH 安装的 @modelcontextprotocol/client v2.2.0（Electron ASAR 内）连接临时 AgentApiServer。
 *
 * 目的：验证 DSH 实际使用的客户端配置 versionNegotiation:{mode:'auto'} 会先以 2026-07-28 发起
 * server/discover 探测，被本服务（仅支持 2025-06-18 / 2025-11-25）以 400 拒绝后，自动回退 legacy
 * 并完成 initialize → tools/list(19) → tools/call → session 清理。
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
const {agentModule} = require('./_paths.cjs');
const {EXPECTED_TOOL_NAMES, APP_VERSION, registerFakeTools} = require('./fake-tools.cjs');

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

const TOKEN = crypto.randomBytes(32).toString('base64url');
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

const registry = new ToolRegistry();
registerFakeTools(registry, ToolError);
const logLines = [];
const server = new AgentApiServer({
    registry,
    token: TOKEN,
    appVersion: APP_VERSION,
    logger: line => logLines.push(line)
});
const port = await server.listen(0);
const baseUrl = `http://127.0.0.1:${port}`;
const mcpUrl = new URL(`${baseUrl}/mcp`);
console.log(`临时 AgentApiServer: ${mcpUrl.href}（端口 ${port}，令牌随机生成）`);

const requests = [];
const originalFetch = globalThis.fetch;
const instrumentedFetch = async (input, init = {}) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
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
        method,
        rpcMethod,
        protocolHeader: headers.get('mcp-protocol-version'),
        bodyProtocolVersion,
        hasSession: headers.has('mcp-session-id'),
        auth: headers.get('authorization') === `Bearer ${TOKEN}`
    };
    requests.push(entry);
    const response = await originalFetch(input, init);
    entry.status = response.status;
    return response;
};

const transport = new StreamableHTTPClientTransport(mcpUrl, {
    fetch: instrumentedFetch,
    requestInit: {headers: {Authorization: `Bearer ${TOKEN}`}}
});
const client = new Client(
    {name: 'dsh-mcp-client-w5-probe', version: '0.0.1'},
    {capabilities: {}, versionNegotiation: {mode: 'auto'}}
);
let connected = false;
let terminated = false;

try {
    await test('DSH client 2.2.0：先探测 2026-07-28（server/discover），失败后自动回退 legacy 握手', async () => {
        await client.connect(transport);
        connected = true;
        assert.match(transport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/);
        assert.ok(requests.length >= 3, `至少应有 discover 探测 + initialize + notifications/initialized，实际 ${requests.length}`);

        const probe = requests[0];
        assert.equal(probe.method, 'POST');
        assert.equal(probe.rpcMethod, 'server/discover', `首个请求应为 server/discover，实际 ${JSON.stringify(requests.slice(0, 3))}`);
        assert.match(probe.protocolHeader ?? '', /^2026-/, `探测请求应带 2026-* 协议头，实际 ${String(probe.protocolHeader)}`);
        assert.equal(probe.status, 400, '服务端应拒绝不支持的 2026-* 协议头（400）');
        assert.equal(probe.hasSession, false, '探测阶段不应带 session');

        const initialize = requests.find(item => item.rpcMethod === 'initialize');
        assert.ok(initialize, '回退后应发送 legacy initialize');
        assert.ok(
            ['2025-06-18', '2025-11-25'].includes(initialize.bodyProtocolVersion),
            `legacy initialize 协商版本应在支持列表内，实际 ${String(initialize.bodyProtocolVersion)}`
        );
        assert.equal(initialize.status, 200);
        assert.ok(['2025-06-18', '2025-11-25'].includes(transport.protocolVersion));

        assert.deepStrictEqual(client.getServerVersion(), {name: 'harmonic', version: APP_VERSION});
        assert.deepStrictEqual(client.getServerCapabilities(), {tools: {listChanged: false}});
        console.log(`      探测请求：${probe.method} ${probe.rpcMethod} MCP-Protocol-Version=${probe.protocolHeader} → HTTP ${probe.status}`);
        console.log(`      回退握手：initialize protocolVersion=${initialize.bodyProtocolVersion} → HTTP ${initialize.status}，session=${transport.sessionId.slice(0, 8)}…`);
    });

    await test('DSH client 2.2.0：tools/list 拿到 19 个工具且名字与 ToolRegistry 一致', async () => {
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 19);
        const names = listed.tools.map(tool => tool.name);
        assert.deepStrictEqual(names, EXPECTED_TOOL_NAMES);
        assert.deepStrictEqual(names, registry.list().map(tool => tool.name));
        for (const tool of listed.tools) {
            assert.equal(tool.inputSchema?.type, 'object');
            assert.ok(typeof tool.description === 'string' && tool.description.length > 0);
        }
    });

    await test('DSH client 2.2.0：tools/call 成功 / 错参 isError', async () => {
        const ok = await client.callTool({name: 'system_info', arguments: {}});
        assert.ok(!ok.isError, 'system_info 不应返回 isError');
        const okPayload = parseToolResult(ok);
        assert.equal(okPayload.ok, true);
        assert.equal(okPayload.data.version, APP_VERSION);

        const play = await client.callTool({name: 'playlist_play', arguments: {tracks: ['id-a'], mode: 'sequence'}});
        assert.ok(!play.isError);
        const playPayload = parseToolResult(play);
        assert.equal(playPayload.ok, true);
        assert.equal(playPayload.data.state, 'playing');

        const bad = await client.callTool({name: 'playback_seek', arguments: {position: 'bad'}});
        assert.equal(bad.isError, true);
        assert.equal(parseToolResult(bad).error.code, 'INVALID_ARGUMENT');

        const business = await client.callTool({name: 'playlist_play', arguments: {tracks: ['fail']}});
        assert.equal(business.isError, true);
        assert.equal(parseToolResult(business).error.code, 'TRACK_NOT_FOUND');
    });

    await test('DSH client 2.2.0：DELETE（terminateSession）清理会话，旧 session 返回 404', async () => {
        const oldSessionId = transport.sessionId;
        assert.ok(oldSessionId);
        await transport.terminateSession();
        terminated = true;
        assert.equal(transport.sessionId, undefined);
        const ping = await originalFetch(`${baseUrl}/mcp`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                'Content-Type': 'application/json',
                'Mcp-Session-Id': oldSessionId
            },
            body: JSON.stringify({jsonrpc: '2.0', id: 77, method: 'ping'})
        });
        assert.equal(ping.status, 404);
        const body = await ping.json();
        assert.equal(body.error.code, -32001);
    });
} finally {
    if (connected && !terminated) {
        try {
            await transport.terminateSession();
        } catch {
            /* 忽略清理异常 */
        }
    }
    try {
        await client.close();
    } catch {
        /* 忽略清理异常 */
    }
    try {
        await transport.close();
    } catch {
        /* 忽略清理异常 */
    }
    server.close();
    for (const key of proxyEnv) {
        if (savedProxy[key] !== undefined) process.env[key] = savedProxy[key];
    }
    assert.equal(server.isRunning, false);
    assert.ok(requests.every(item => item.auth), '每个请求都必须带正确 Authorization 头');
    assert.ok(logLines.length > 0);
    assert.ok(logLines.every(line => !line.includes(TOKEN)), '请求日志不得包含令牌');
}

console.log(`\n请求序列：${requests.map(item => `${item.rpcMethod ?? item.method}${item.protocolHeader ? `[${item.protocolHeader}]` : ''}→${item.status}`).join(' | ')}`);
console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
