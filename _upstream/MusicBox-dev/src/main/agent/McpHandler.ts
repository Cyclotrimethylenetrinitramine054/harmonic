/**
 * MCP Streamable HTTP（legacy 2025-06-18 / 2025-11-25）处理器（纯 Node）。
 *
 * - 单端点 POST /mcp：每次请求一条 JSON-RPC 消息，直接返回 application/json 单条响应（不发 SSE）；
 * - initialize 创建内存会话并通过 Mcp-Session-Id 返回；会话 60 分钟滑动过期；
 * - 通知/客户端响应（无 id）→ 202 空 body；DELETE 结束会话 → 204；
 * - 协议版本不支持 → HTTP 400；未知/过期会话 → HTTP 404；未知方法 → -32601。
 */

import * as crypto from 'crypto';
import type {ToolRegistry} from './ToolRegistry';
import type {AgentTokenScope} from './contracts';

export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-11-25'];
export const MCP_HIGHEST_PROTOCOL_VERSION = '2025-11-25';
export const MCP_SESSION_TTL_MS = 60 * 60 * 1000;

const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_SESSION_NOT_FOUND = -32001;
const MAX_METHOD_LENGTH = 200;

export interface McpHandlerOptions {
    serverVersion: string;
    serverName?: string;
    sessionTtlMs?: number;
    /** 测试可注入假时钟（毫秒） */
    now?: () => number;
}

export interface McpRequestHeaders {
    sessionId?: string;
    protocolVersion?: string;
}

export interface McpHttpResponse {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
}

interface McpSession {
    id: string;
    protocolVersion: string;
    createdAt: number;
    lastSeenAt: number;
    initialized: boolean;
}

type JsonRpcId = string | number | null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
    return {jsonrpc: '2.0', id, result};
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
    const error: Record<string, unknown> = {code, message};
    if (data !== undefined) error.data = data;
    return {jsonrpc: '2.0', id, error};
}

function isValidId(value: unknown): value is JsonRpcId {
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || value === null;
}

export class McpHandler {
    private readonly registry: ToolRegistry;
    private readonly serverName: string;
    private readonly serverVersion: string;
    private readonly sessionTtlMs: number;
    private readonly now: () => number;
    private readonly sessions = new Map<string, McpSession>();
    private readonly sweepTimer: NodeJS.Timeout;

    constructor(registry: ToolRegistry, options: McpHandlerOptions) {
        this.registry = registry;
        this.serverName = options.serverName ?? 'harmonic';
        this.serverVersion = options.serverVersion;
        this.sessionTtlMs = options.sessionTtlMs ?? MCP_SESSION_TTL_MS;
        this.now = options.now ?? (() => Date.now());
        const sweepIntervalMs = Math.max(1000, Math.min(60_000, Math.floor(this.sessionTtlMs)));
        this.sweepTimer = setInterval(() => this.sweepExpired(), sweepIntervalMs);
        this.sweepTimer.unref();
    }

    getSessionCount(): number {
        return this.sessions.size;
    }

    clearSessions(): void {
        this.sessions.clear();
    }

    /** 停止会话清理定时器；调用后 handler 不应再被复用 */
    dispose(): void {
        clearInterval(this.sweepTimer);
        this.sessions.clear();
    }

    async handlePost(
        parsedBody: unknown,
        headers: McpRequestHeaders,
        scope?: AgentTokenScope
    ): Promise<McpHttpResponse> {
        if (!isPlainObject(parsedBody)) {
            return {status: 400, body: rpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request')};
        }
        const body = parsedBody;
        if (body.jsonrpc !== '2.0') {
            return {status: 400, body: rpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"')};
        }

        const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
        const rawId: unknown = body.id;
        if (hasId && !isValidId(rawId)) {
            return {status: 400, body: rpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: invalid id')};
        }
        const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;

        const method = body.method;
        if (method === undefined) {
            // 客户端发来的 JSON-RPC 响应（本服务不主动发请求，收到时按规范静默接受）
            if (hasId && ('result' in body || 'error' in body)) {
                return {status: 202};
            }
            return {status: 400, body: rpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request: method is required')};
        }
        if (typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
            return {status: 400, body: rpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request: invalid method')};
        }
        if ('params' in body && body.params !== undefined && body.params !== null && typeof body.params !== 'object') {
            return {status: 400, body: rpcError(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request: params must be an object or array')};
        }

        const protocolHeader = headers.protocolVersion;
        if (protocolHeader !== undefined && !MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(protocolHeader)) {
            return {
                status: 400,
                body: rpcError(hasId ? id : null, JSON_RPC_INVALID_REQUEST, 'Unsupported MCP-Protocol-Version header', {
                    supported: [...MCP_SUPPORTED_PROTOCOL_VERSIONS]
                })
            };
        }

        if (method === 'initialize') {
            if (!hasId) {
                return {status: 400, body: rpcError(null, JSON_RPC_INVALID_REQUEST, 'initialize must be a request with an id')};
            }
            const params = body.params;
            if (!isPlainObject(params) || typeof params.protocolVersion !== 'string') {
                return {status: 200, body: rpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: protocolVersion is required')};
            }
            const negotiated = MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
                ? params.protocolVersion
                : MCP_HIGHEST_PROTOCOL_VERSION;
            const session = this.createSession(negotiated);
            return {
                status: 200,
                headers: {'Mcp-Session-Id': session.id},
                body: rpcResult(id, {
                    protocolVersion: negotiated,
                    capabilities: {tools: {listChanged: false}},
                    serverInfo: {name: this.serverName, version: this.serverVersion}
                })
            };
        }

        const sessionId = headers.sessionId;
        if (!sessionId) {
            return {
                status: 400,
                body: rpcError(hasId ? id : null, JSON_RPC_INVALID_REQUEST, 'Missing Mcp-Session-Id header')
            };
        }
        const session = this.getLiveSession(sessionId);
        if (!session) {
            return {
                status: 404,
                body: rpcError(hasId ? id : null, JSON_RPC_SESSION_NOT_FOUND, 'Session not found or expired')
            };
        }

        // 通知（或客户端响应）：无 id，一律 202 空 body
        if (!hasId) {
            if (method === 'notifications/initialized') {
                session.initialized = true;
            }
            return {status: 202};
        }

        switch (method) {
            case 'ping':
                return {status: 200, body: rpcResult(id, {})};
            case 'notifications/initialized':
                session.initialized = true;
                return {status: 200, body: rpcResult(id, {})};
            case 'tools/list':
                return {
                    status: 200,
                    body: rpcResult(id, {
                        // MCP Tool 仅暴露标准字段；requiredScope 等内部字段不对外
                        tools: this.registry.list(scope).map(tool => ({
                            name: tool.name,
                            description: tool.description,
                            inputSchema: tool.inputSchema,
                            annotations: tool.annotations
                        }))
                    })
                };
            case 'tools/call':
                return {status: 200, body: await this.handleToolsCall(id, body.params, scope)};
            default:
                return {status: 200, body: rpcError(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found')};
        }
    }

    handleDelete(headers: McpRequestHeaders): McpHttpResponse {
        const sessionId = headers.sessionId;
        if (!sessionId) {
            return {status: 404, body: rpcError(null, JSON_RPC_SESSION_NOT_FOUND, 'Session not found')};
        }
        const session = this.getLiveSession(sessionId);
        if (!session) {
            return {status: 404, body: rpcError(null, JSON_RPC_SESSION_NOT_FOUND, 'Session not found or expired')};
        }
        this.sessions.delete(sessionId);
        return {status: 204};
    }

    private async handleToolsCall(
        id: JsonRpcId,
        params: unknown,
        scope?: AgentTokenScope
    ): Promise<Record<string, unknown>> {
        if (!isPlainObject(params)) {
            return rpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: expected an object with name/arguments');
        }
        if (typeof params.name !== 'string' || params.name.length === 0) {
            return rpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: tool name is required');
        }
        let args: Record<string, unknown> = {};
        if (params.arguments !== undefined && params.arguments !== null) {
            if (!isPlainObject(params.arguments)) {
                return rpcError(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
            }
            args = params.arguments;
        }

        const outcome = await this.registry.call(params.name, args, {scope});
        const envelope = outcome.ok
            ? {ok: true, data: outcome.data === undefined ? null : outcome.data}
            : {ok: false, error: outcome.error};
        let text: string;
        try {
            text = JSON.stringify(envelope);
        } catch {
            text = JSON.stringify({ok: false, error: {code: 'INTERNAL', message: 'Tool result is not serializable'}});
            return rpcResult(id, {content: [{type: 'text', text}], isError: true});
        }
        return rpcResult(id, {
            content: [{type: 'text', text}],
            isError: !outcome.ok
        });
    }

    private createSession(protocolVersion: string): McpSession {
        const timestamp = this.now();
        const session: McpSession = {
            id: crypto.randomBytes(32).toString('base64url'),
            protocolVersion,
            createdAt: timestamp,
            lastSeenAt: timestamp,
            initialized: false
        };
        this.sessions.set(session.id, session);
        return session;
    }

    private getLiveSession(sessionId: string): McpSession | null {
        const session = this.sessions.get(sessionId);
        if (!session) return null;
        const timestamp = this.now();
        if (timestamp - session.lastSeenAt > this.sessionTtlMs) {
            this.sessions.delete(sessionId);
            return null;
        }
        session.lastSeenAt = timestamp;
        return session;
    }

    private sweepExpired(): void {
        const timestamp = this.now();
        for (const [sessionId, session] of this.sessions) {
            if (timestamp - session.lastSeenAt > this.sessionTtlMs) {
                this.sessions.delete(sessionId);
            }
        }
    }
}
