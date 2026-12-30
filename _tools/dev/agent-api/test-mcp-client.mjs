/**
 * 真实标准 MCP 客户端验收（P0；renderer 自带的 @modelcontextprotocol/sdk v1.32.2，ESM）。
 *
 * 进程内启动临时 AgentApiServer（127.0.0.1:0 随机端口、随机双令牌 control/admin、假工具），
 * 用 SDK 的 Client + StreamableHTTPClientTransport 完成：
 *   admin：initialize/session → tools/list(37，不含 requiredScope) → tools/call（成功/业务错误/错参 isError）
 *   control：独立 session → tools/list(34) → admin-only call 返回 isError+FORBIDDEN → 控制类工具成功（含 P1 新工具）
 *   → 错误令牌 401 → DELETE/close 清理。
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
const {RENDERER_SDK_DIR, agentModule} = require('./_paths.cjs');
const {
    EXPECTED_TOOL_NAMES,
    CONTROL_TOOL_NAMES,
    ADMIN_ONLY_TOOL_NAMES,
    APP_VERSION,
    registerFakeTools
} = require('./fake-tools.cjs');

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
    assert.ok(result && Array.isArray(result.content), 'tools/call 结果应包含 content');
    const textBlock = result.content.find(item => item.type === 'text');
    assert.ok(textBlock, 'tools/call 结果应包含 text 内容');
    return JSON.parse(textBlock.text);
}

function assertMcpToolShape(tools) {
    for (const tool of tools) {
        assert.equal(Object.prototype.hasOwnProperty.call(tool, 'requiredScope'), false, `${tool.name} 不应暴露 requiredScope`);
        assert.deepEqual(Object.keys(tool).sort(), ['annotations', 'description', 'inputSchema', 'name'], `${tool.name} 字段`);
        assert.equal(typeof tool.description, 'string');
        assert.ok(tool.description.length > 0, `${tool.name} 缺少 description`);
        assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema.type`);
        assert.equal(typeof tool.annotations, 'object');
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
console.log(`临时 AgentApiServer: ${mcpUrl.href}（双令牌随机生成，端口 ${port}）`);

function makeTransport(token) {
    return new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: {headers: {Authorization: `Bearer ${token}`}}
    });
}

function makeClient(name) {
    return new Client({name, version: '1.0.0'}, {capabilities: {}});
}

const adminTransport = makeTransport(TOKENS.admin);
const adminClient = makeClient('harmonic-p0-mcp-client-admin');
const controlTransport = makeTransport(TOKENS.control);
const controlClient = makeClient('harmonic-p0-mcp-client-control');
let adminConnected = false;
let adminTerminated = false;
let controlConnected = false;
let controlTerminated = false;

try {
    await test('initialize：admin 真实 SDK 握手成功，返回 session 与 serverInfo', async () => {
        await adminClient.connect(adminTransport);
        adminConnected = true;
        assert.match(adminTransport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/, 'transport.sessionId 应为 43 字符 base64url');
        assert.deepEqual(adminClient.getServerVersion(), {name: 'harmonic', version: APP_VERSION});
        assert.deepEqual(adminClient.getServerCapabilities(), {tools: {listChanged: false}});
        assert.ok(
            ['2025-06-18', '2025-11-25'].includes(adminTransport.protocolVersion),
            `协商版本应在支持列表内，实际 ${String(adminTransport.protocolVersion)}`
        );
        console.log(`      admin sessionId=${adminTransport.sessionId.slice(0, 8)}… protocolVersion=${adminTransport.protocolVersion}`);
    });

    await test('tools/list：admin 拿到 37 个工具，名字/schema 与 ToolRegistry 一致，且不含 requiredScope', async () => {
        const listed = await adminClient.listTools();
        assert.ok(Array.isArray(listed.tools));
        assert.equal(listed.tools.length, 37);
        const names = listed.tools.map(tool => tool.name);
        assert.deepEqual(names, EXPECTED_TOOL_NAMES);
        assert.deepEqual(names, registry.list().map(tool => tool.name));
        assert.equal(registry.list().length, 37);
        assert.equal(registry.list('control').length, 34);
        assertMcpToolShape(listed.tools);
        // 写工具 schema 带 clientRequestId；读工具不带
        for (const tool of listed.tools) {
            const props = tool.inputSchema.properties ?? {};
            if (tool.annotations.readOnlyHint === true) {
                assert.equal('clientRequestId' in props, false, `${tool.name} 读工具 schema 不应含 clientRequestId`);
            } else {
                assert.equal('clientRequestId' in props, true, `${tool.name} 写工具 schema 应含 clientRequestId`);
            }
        }
        console.log(`      tools=${names.join(', ')}`);
    });

    await test('tools/call：system_info 成功，返回 isError=false 的 {ok:true,data}', async () => {
        const result = await adminClient.callTool({name: 'system_info', arguments: {}});
        assert.equal(result.isError, false);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, true);
        assert.equal(payload.data.version, APP_VERSION);
        assert.equal(payload.data.running, true);
    });

    await test('tools/call：playlist_play 假数据成功（tracks + radio）', async () => {
        const args = {tracks: ['id-a', 'id-b'], mode: 'radio', explore: 0.4};
        const result = await adminClient.callTool({name: 'playlist_play', arguments: args});
        assert.equal(result.isError, false);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, true);
        assert.equal(payload.data.state, 'playing');
        assert.equal(payload.data.queueMode, 'replace');
        assert.equal(payload.data.operationId, 'op-fake-1');
        assert.deepEqual(payload.data.echo, args);
    });

    await test('tools/call：P1 新工具 playback_wait_for_change / playback_cancel_pending 可用且 schema 生效', async () => {
        const wait = await adminClient.callTool({name: 'playback_wait_for_change', arguments: {sinceRevision: 2, timeoutMs: 0}});
        assert.equal(wait.isError, false);
        const waitPayload = parseToolResult(wait);
        assert.equal(waitPayload.ok, true);
        assert.equal(waitPayload.data.changed, false);
        assert.deepEqual(waitPayload.data.echo, {sinceRevision: 2, timeoutMs: 0});

        const cancel = await adminClient.callTool({
            name: 'playback_cancel_pending', arguments: {clientRequestId: 'mcp-cancel-1'}
        });
        assert.equal(cancel.isError, false);
        const cancelPayload = parseToolResult(cancel);
        assert.equal(cancelPayload.ok, true);
        assert.equal(cancelPayload.data.cancelledCount, 0);
        assert.deepEqual(cancelPayload.data.cancelled, []);
        assert.equal(cancelPayload.data.echo.clientRequestId, undefined);

        const badWait = await adminClient.callTool({name: 'playback_wait_for_change', arguments: {sinceRevision: -1}});
        assert.equal(badWait.isError, true);
        assert.equal(parseToolResult(badWait).error.code, 'INVALID_ARGUMENT');
    });

    await test('tools/call：业务错误（TRACK_NOT_FOUND）映射为 isError=true + 结构化 error', async () => {
        const result = await adminClient.callTool({name: 'playlist_play', arguments: {tracks: ['fail']}});
        assert.equal(result.isError, true);
        const payload = parseToolResult(result);
        assert.equal(payload.ok, false);
        assert.equal(payload.error.code, 'TRACK_NOT_FOUND');
        assert.deepEqual(payload.error.details, {unresolved: ['fail']});
    });

    await test('tools/call：故意错参/未知工具触发 isError + INVALID_ARGUMENT/NOT_FOUND', async () => {
        const badType = await adminClient.callTool({name: 'playback_seek', arguments: {position: 'not-a-number'}});
        assert.equal(badType.isError, true);
        assert.equal(parseToolResult(badType).error.code, 'INVALID_ARGUMENT');

        const unknownArg = await adminClient.callTool({name: 'library_search_tracks', arguments: {bogus: 1}});
        assert.equal(unknownArg.isError, true);
        assert.equal(parseToolResult(unknownArg).error.code, 'INVALID_ARGUMENT');

        const missingOperation = await adminClient.callTool({name: 'playback_get_operation', arguments: {}});
        assert.equal(missingOperation.isError, true);
        assert.equal(parseToolResult(missingOperation).error.code, 'INVALID_ARGUMENT');

        const badStateLimit = await adminClient.callTool({name: 'playback_get_state', arguments: {queueLimit: 501}});
        assert.equal(badStateLimit.isError, true);
        assert.equal(parseToolResult(badStateLimit).error.code, 'INVALID_ARGUMENT');

        const unknownTool = await adminClient.callTool({name: 'no_such_tool', arguments: {}});
        assert.equal(unknownTool.isError, true);
        assert.equal(parseToolResult(unknownTool).error.code, 'NOT_FOUND');
    });

    await test('control 客户端：独立 session tools/list 34；admin-only 工具 isError+FORBIDDEN；控制类工具可用', async () => {
        await controlClient.connect(controlTransport);
        controlConnected = true;
        assert.match(controlTransport.sessionId ?? '', /^[A-Za-z0-9_-]{43}$/);
        assert.notEqual(controlTransport.sessionId, adminTransport.sessionId);
        assert.ok(['2025-06-18', '2025-11-25'].includes(controlTransport.protocolVersion));

        const listed = await controlClient.listTools();
        assert.equal(listed.tools.length, 34);
        const names = listed.tools.map(tool => tool.name);
        assert.deepEqual(names, CONTROL_TOOL_NAMES);
        for (const adminTool of ADMIN_ONLY_TOOL_NAMES) {
            assert.ok(!names.includes(adminTool), `${adminTool} 不应出现在 control 工具列表`);
        }
        assertMcpToolShape(listed.tools);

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

        const op = await controlClient.callTool({name: 'playback_get_operation', arguments: {operationId: 'op-1'}});
        assert.equal(op.isError, false);
        const opPayload = parseToolResult(op);
        assert.equal(opPayload.ok, true);
        assert.equal(opPayload.data.operationId, 'op-1');
        assert.equal(opPayload.data.status, 'completed');

        const playTrack = await controlClient.callTool({name: 'playback_play_track', arguments: {track: 'id-a'}});
        assert.equal(playTrack.isError, false);
        const playPayload = parseToolResult(playTrack);
        assert.equal(playPayload.ok, true);
        assert.equal(playPayload.data.queueMode, 'insertNext');
        assert.deepEqual(playPayload.data.echo, {track: 'id-a'});

        const jobStatus = await controlClient.callTool({name: 'job_status', arguments: {jobId: 'job-1'}});
        assert.equal(jobStatus.isError, false);
        const jobPayload = parseToolResult(jobStatus);
        assert.equal(jobPayload.ok, true);
        assert.equal(jobPayload.data.jobId, 'job-1');
        const wait = await controlClient.callTool({
            name: 'playback_wait_for_change', arguments: {sinceRevision: 0, timeoutMs: 0}
        });
        assert.equal(wait.isError, false);
        assert.equal(parseToolResult(wait).data.echo.sinceRevision, 0);
        const cancel = await controlClient.callTool({name: 'playback_cancel_pending', arguments: {}});
        assert.equal(cancel.isError, false);
        assert.equal(parseToolResult(cancel).data.cancelledCount, 0);

        const favorites = await controlClient.callTool({name: 'library_get_favorites', arguments: {limit: 5}});
        assert.equal(favorites.isError, false, '控制令牌可调用 P1 收藏读取');
        assert.deepEqual(parseToolResult(favorites).data.echo, {limit: 5});

        // admin 客户端同会话继续可用
        const adminList = await adminClient.listTools();
        assert.equal(adminList.tools.length, 37);
        console.log(`      control sessionId=${controlTransport.sessionId.slice(0, 8)}… tools=${names.length}`);
    });

    await test('auth：错误令牌在真实 SDK 握手阶段被 401 拒绝', async () => {
        const badTransport = makeTransport('wrong-token-0123456789abcdefghijklmnopqrstu');
        const badClient = makeClient('harmonic-p0-bad-token');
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

    await test('DELETE /mcp：terminateSession 后旧 session 失效（404 / -32001，admin 与 control 两组）', async () => {
        for (const [transport, token, label] of [
            [adminTransport, TOKENS.admin, 'admin'],
            [controlTransport, TOKENS.control, 'control']
        ]) {
            const oldSessionId = transport.sessionId;
            assert.ok(oldSessionId, `${label} session`);
            await transport.terminateSession();
            if (label === 'admin') adminTerminated = true;
            else controlTerminated = true;
            assert.equal(transport.sessionId, undefined, `${label} terminateSession 后 sessionId 应清空`);

            const ping = await fetch(`${baseUrl}/mcp`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Mcp-Session-Id': oldSessionId
                },
                body: JSON.stringify({jsonrpc: '2.0', id: 99, method: 'ping'})
            });
            assert.equal(ping.status, 404, `${label} old session 404`);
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
    assert.equal(server.isRunning, false, 'server.close() 后 isRunning 应为 false');
    assert.ok(logLines.length > 0, '服务端 logger 应记录到请求日志');
    assert.ok(logLines.every(line => !line.includes(TOKENS.admin) && !line.includes(TOKENS.control)), '请求日志不得包含令牌');
}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
