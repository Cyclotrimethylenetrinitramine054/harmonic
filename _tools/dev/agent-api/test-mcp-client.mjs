/**
 * 真实标准 MCP 客户端验收（renderer 自带的 @modelcontextprotocol/sdk v1.32.2，ESM）。
 *
 * 进程内启动临时 AgentApiServer（127.0.0.1:0 随机端口、随机令牌、假工具），
 * 用 SDK 的 Client + StreamableHTTPClientTransport 完成：
 *   initialize/session → tools/list(19) → tools/call（成功、业务错误、错参 isError）→ DELETE/close 清理。
 * 并验证错误令牌被拒绝。
 *
 * 运行：node _tools/dev/agent-api/test-mcp-client.mjs（需先编译主进程）
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const require = createRequire(import.meta.url);
const {REPO_ROOT, RENDERER_SDK_DIR, agentModule} = require('./_paths.cjs');
const {EXPECTED_TOOL_NAMES, APP_VERSION, registerFakeTools} = require('./fake-tools.cjs');

const {ToolRegistry, ToolError} = agentModule('ToolRegistry');
const {AgentApiServer} = agentModule('AgentApiServer');

const sdkClientEntry = path.join(RENDERER_SDK_DIR, 'dist', 'esm', 'client', 'index.js');
const sdkTransportEntry = path.join(RENDERER_SDK_DIR, 'dist', 'esm', 'client', 'streamableHttp.js');
for (const entry of [sdkClientEntry, sdkTransportEntry]) {
    if (!fs.existsSync(entry)) {
        console.error(`缺少 MCP SDK 文件：${entry}`);
        console.error('请确认 _upstream/MusicBox-dev/src/renderer/node_modules 已安装 @modelcontextprotocol/sdk@1.32.2。');
        process.exit(2);
    }
}

const {Client} = await import(pathToFileURL(sdkClientEntry).href);
const {StreamableHTTPClientTransport} = await import(pathToFileURL(sdkTransportEntry).href);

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
    assert.ok(result && Array.isArray(result.content), 'tools/call 结果应包含 content');
    const textBlock = result.content.find(item => item.type === 'text');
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
console.log(`临时 AgentApiServer: ${mcpUrl.href}（123 令牌随机生成，端口 ${port}）`);

function makeTransport(token = TOKEN) {
    return new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: {headers: {Authorization: `Bearer ${token}`}}
    });
}

const transport = makeTransport();
const client = new Client(
    {name: 'harmonic-w5-mcp-client-test', version: '1.0.0'},
    {capabilities: {}}
);
let connected = false;
let terminated = false;

try {
    await test('initialize：真实 SDK 握手成功，返回 session 与 serverInfo', async () => {
        await client.connect(transport);
        connected = true;
        assert.match(transport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/, 'transport.sessionId 应为 43 字符 base64url');
        assert.deepStrictEqual(client.getServerVersion(), {name: 'harmonic', version: APP_VERSION});
        assert.deepStrictEqual(client.getServerCapabilities(), {tools: {listChanged: false}});
        assert.ok(
            ['2025-06-18', '2025-11-25'].includes(transport.protocolVersion),
            `协商版本应在支持列表内，实际 ${String(transport.protocolVersion)}`
        );
        console.log(`      sessionId=${transport.sessionId.slice(0, 8)}… protocolVersion=${transport.protocolVersion}`);
    });

    await test('tools/list：真实 SDK 拿到 19 个工具，名字/描述/inputSchema 与 ToolRegistry 一致', async () => {
        const listed = await client.listTools();
        assert.ok(Array.isArray(listed.tools));
        assert.equal(listed.tools.length, 19);
        const names = listed.tools.map(tool => tool.name);
        assert.deepStrictEqual(names, EXPECTED_TOOL_NAMES);
        assert.deepStrictEqual(names, registry.list().map(tool => tool.name));
        for (const tool of listed.tools) {
            assert.equal(typeof tool.description, 'string');
            assert.ok(tool.description.length > 0, `${tool.name} 缺少 description`);
            assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema.type`);
            assert.equal(typeof tool.annotations, 'object');
        }
        console.log(`      tools=${names.join(', ')}`);
    });

    await test('tools/call：system_info 成功，返回 isError=false 的 {ok:true,data}', async () => {
        const result = await client.callTool({name: 'system_info', arguments: {}});
        assert.equal(result.isError, false);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, true);
        assert.equal(payload.data.version, APP_VERSION);
        assert.equal(payload.data.running, true);
    });

    await test('tools/call：playlist_play 假数据成功（tracks + radio）', async () => {
        const args = {tracks: ['id-a', 'id-b'], mode: 'radio', explore: 0.4};
        const result = await client.callTool({name: 'playlist_play', arguments: args});
        assert.equal(result.isError, false);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, true);
        assert.deepStrictEqual(payload.data, {state: 'playing', echo: args});
    });

    await test('tools/call：业务错误（TRACK_NOT_FOUND）映射为 isError=true + 结构化 error', async () => {
        const result = await client.callTool({name: 'playlist_play', arguments: {tracks: ['fail']}});
        assert.equal(result.isError, true);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, false);
        assert.equal(payload.error.code, 'TRACK_NOT_FOUND');
        assert.deepStrictEqual(payload.error.details, {unresolved: ['fail']});
    });

    await test('tools/call：故意错参（position 传字符串）触发 isError + INVALID_ARGUMENT', async () => {
        const badType = await client.callTool({name: 'playback_seek', arguments: {position: 'not-a-number'}});
        assert.equal(badType.isError, true);
        assert.equal(parseToolResult(badType).error.code, 'INVALID_ARGUMENT');

        const unknownArg = await client.callTool({name: 'library_search_tracks', arguments: {bogus: 1}});
        assert.equal(unknownArg.isError, true);
        assert.equal(parseToolResult(unknownArg).error.code, 'INVALID_ARGUMENT');

        const unknownTool = await client.callTool({name: 'no_such_tool', arguments: {}});
        assert.equal(unknownTool.isError, true);
        assert.equal(parseToolResult(unknownTool).error.code, 'NOT_FOUND');
    });

    await test('auth：错误令牌在真实 SDK 握手阶段被 401 拒绝', async () => {
        const badTransport = makeTransport('wrong-token-0123456789abcdefghijklmnopqrstu');
        const badClient = new Client({name: 'harmonic-w5-bad-token', version: '1.0.0'}, {capabilities: {}});
        let rejected = null;
        try {
            await badClient.connect(badTransport);
        } catch (error) {
            rejected = error;
        } finally {
            try {
                await badTransport.close();
            } catch {
                /* 忽略清理异常 */
            }
        }
        assert.ok(rejected, '错误令牌必须连接失败');
        const detail = `${rejected.message ?? ''} ${rejected.code ?? ''}`;
        assert.match(detail, /401|Unauthorized|UNAUTHORIZED/i, `错误应体现 401/鉴权失败，实际：${detail}`);
        assert.equal(badTransport.sessionId, undefined, '被拒绝的连接不应拿到 session');
    });

    await test('DELETE /mcp：terminateSession 后旧 session 失效（404 / -32001）', async () => {
        const oldSessionId = transport.sessionId;
        assert.ok(oldSessionId);
        await transport.terminateSession();
        terminated = true;
        assert.equal(transport.sessionId, undefined, 'terminateSession 后 sessionId 应清空');

        const ping = await fetch(`${baseUrl}/mcp`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                'Content-Type': 'application/json',
                'Mcp-Session-Id': oldSessionId
            },
            body: JSON.stringify({jsonrpc: '2.0', id: 99, method: 'ping'})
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
    assert.equal(server.isRunning, false, 'server.close() 后 isRunning 应为 false');
    assert.ok(logLines.length > 0, '服务端 logger 应记录到请求日志');
    assert.ok(logLines.every(line => !line.includes(TOKEN)), '请求日志不得包含令牌');
}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
