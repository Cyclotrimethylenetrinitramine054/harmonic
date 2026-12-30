/**
 * Agent API 本地 HTTP 服务（纯 Node，不经 electron，可单测）。
 *
 * - 只绑定 127.0.0.1；所有请求先做 Host/Origin/Bearer 鉴权（见 AgentAuth）；
 * - POST /mcp 交 McpHandler；DELETE /mcp 交 McpHandler；GET /mcp → 405；
 * - /api/v1/* 交 RestRouter；
 * - 请求体上限 1 MiB（413）；带 body 的请求必须是 application/json（415）；JSON 解析失败 400；
 * - 所有响应带 Cache-Control: no-store，不输出任何 CORS 头；
 * - 日志只记方法、路径（不含查询串）、状态码与耗时，不记 header/body/token。
 */

import * as http from 'http';
import type {Socket} from 'net';
import {AgentAuth, buildGraceHeaders, LOOPBACK_HOST} from './AgentAuth';
import {McpHandler} from './McpHandler';
import type {RestHttpResult} from './RestRouter';
import {RestRouter} from './RestRouter';
import type {ToolRegistry} from './ToolRegistry';
import type {AgentApiTokens, AgentTokenGraceMap, AgentTokenScope} from './contracts';

const MAX_BODY_BYTES = 1024 * 1024;

export interface AgentApiServerOptions {
    registry: ToolRegistry;
    /** 旧单令牌（兼容；视为 admin）。与 tokens 同时提供时以 tokens 为准 */
    token?: string;
    /** 双令牌（control / admin），优先于 token */
    tokens?: AgentApiTokens;
    /** 轮换宽限记录（可选；宽限期内旧令牌仍可认证，响应带宽限响应头） */
    grace?: AgentTokenGraceMap;
    /** 时钟注入（测试用；默认系统时间） */
    now?: () => Date;
    appVersion: string;
    mcpHandler?: McpHandler;
    restRouter?: RestRouter;
    auth?: AgentAuth;
    logger?: (line: string) => void;
}

type BodyErrorKind = 'too-large' | 'content-type' | 'parse' | 'aborted';

type BodyReadResult =
    | {ok: true; value: unknown}
    | {ok: false; status: number; kind: BodyErrorKind; message: string};

function firstHeader(value: string | string[] | undefined): string | undefined {
    if (Array.isArray(value)) return value[0];
    return value;
}

function isJsonContentType(value: string | string[] | undefined): boolean {
    const header = firstHeader(value);
    if (!header) return false;
    const mediaType = header.split(';', 1)[0].trim().toLowerCase();
    return mediaType === 'application/json';
}

function envelope(code: string, message: string): Record<string, unknown> {
    return {ok: false, error: {code, message}};
}

function rpcError(code: number, message: string): Record<string, unknown> {
    return {jsonrpc: '2.0', id: null, error: {code, message}};
}

export class AgentApiServer {
    private readonly auth: AgentAuth;
    private readonly mcp: McpHandler;
    private readonly rest: RestRouter;
    private readonly logger: (line: string) => void;
    private readonly server: http.Server;
    private readonly sockets = new Set<Socket>();
    private listeningPort: number | null = null;
    private closed = false;

    constructor(options: AgentApiServerOptions) {
        if (options.auth) {
            this.auth = options.auth;
        } else if (options.tokens) {
            this.auth = new AgentAuth(options.tokens, {grace: options.grace, now: options.now});
        } else if (typeof options.token === 'string') {
            this.auth = new AgentAuth(options.token, {grace: options.grace, now: options.now});
        } else {
            throw new Error('AgentApiServer requires token or tokens');
        }
        this.mcp = options.mcpHandler ?? new McpHandler(options.registry, {serverVersion: options.appVersion});
        this.rest = options.restRouter ?? new RestRouter(options.registry);
        this.logger = options.logger ?? ((line: string) => console.log(line));

        this.server = http.createServer((req, res) => {
            void this.handleRequest(req, res);
        });
        this.server.on('connection', (socket: Socket) => {
            this.sockets.add(socket);
            socket.on('close', () => {
                this.sockets.delete(socket);
            });
        });
        this.server.on('error', (error: Error) => {
            this.listeningPort = null;
            this.logger(`⚠️ Agent API server error: ${error.message}`);
        });
    }

    get actualPort(): number | null {
        return this.listeningPort;
    }

    get isRunning(): boolean {
        return this.listeningPort !== null && this.server.listening;
    }

    setToken(token: string): void {
        this.auth.setToken(token);
    }

    /** 更新双令牌与宽限记录；未传 grace 时清空宽限（旧令牌立即失效） */
    setTokens(tokens: AgentApiTokens, grace?: AgentTokenGraceMap): void {
        this.auth.setTokens(tokens, grace);
    }

    /**
     * 监听 127.0.0.1:port 并返回实际端口。
     * 端口冲突等 listen 错误会以原始 Error（保留 code，如 EADDRINUSE）reject，由上层决定是否回退 listen(0)；
     * 失败后可再次调用 listen。
     */
    async listen(port: number, host: string = LOOPBACK_HOST): Promise<number> {
        if (this.closed) {
            throw new Error('Agent API server is closed');
        }
        if (host !== LOOPBACK_HOST) {
            throw new Error(`Agent API server must bind to ${LOOPBACK_HOST}`);
        }
        if (this.server.listening) {
            throw new Error('Agent API server is already listening');
        }

        return new Promise<number>((resolve, reject) => {
            const onError = (error: Error): void => {
                this.server.removeListener('listening', onListening);
                this.server.removeListener('error', onError);
                this.listeningPort = null;
                reject(error);
            };
            const onListening = (): void => {
                this.server.removeListener('error', onError);
                const address = this.server.address();
                if (!address || typeof address === 'string') {
                    reject(new Error('Failed to resolve listening address'));
                    return;
                }
                this.listeningPort = address.port;
                resolve(address.port);
            };
            this.server.once('error', onError);
            this.server.once('listening', onListening);
            this.server.listen(port, host);
        });
    }

    /** 同步关闭：停止监听并销毁全部连接/socket；可重复调用 */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.listeningPort = null;
        try {
            this.mcp.dispose();
        } catch {
            /* 忽略清理异常 */
        }
        try {
            this.server.close();
        } catch {
            /* 忽略 */
        }
        for (const socket of [...this.sockets]) {
            try {
                socket.destroy();
            } catch {
                /* 忽略 */
            }
        }
        this.sockets.clear();
        this.server.removeAllListeners('connection');
    }

    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const method = (req.method || 'GET').toUpperCase();
        const startedAt = Date.now();
        let pathForLog = '/';
        let isMcpRoute = false;
        res.once('finish', () => {
            this.logger(`[AgentApi] ${method} ${pathForLog} ${res.statusCode} ${Date.now() - startedAt}ms`);
        });

        try {
            let url: URL;
            try {
                url = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
            } catch {
                this.sendJson(res, 400, envelope('INVALID_ARGUMENT', 'Invalid request URL'));
                return;
            }
            pathForLog = url.pathname;
            isMcpRoute = pathForLog === '/mcp';
            const isRestRoute = pathForLog === '/api/v1' || pathForLog.startsWith('/api/v1/');

            const auth = this.auth.verify(req, this.listeningPort ?? 0);
            if (!auth.ok) {
                const status = auth.status ?? 401;
                const body = isMcpRoute
                    ? rpcError(-32000, auth.message ?? 'Unauthorized')
                    : envelope(auth.code ?? 'UNAUTHORIZED', auth.message ?? 'Unauthorized');
                this.sendJson(res, status, body, auth.headers);
                return;
            }
            if (auth.grace) {
                // 宽限期旧令牌：所有成功认证的响应都带剩余时间与到期时间，提示客户端尽快换新令牌
                for (const [name, value] of Object.entries(buildGraceHeaders(auth.grace))) {
                    res.setHeader(name, value);
                }
            }

            if (isMcpRoute) {
                await this.handleMcp(req, res, method, auth.scope);
                return;
            }
            if (isRestRoute) {
                await this.handleRest(req, res, method, url, auth.scope);
                return;
            }
            this.sendJson(res, 404, envelope('NOT_FOUND', 'Not Found'));
        } catch (error) {
            this.logger(`❌ Agent API 请求处理失败: ${error instanceof Error ? error.message : String(error)}`);
            if (!res.headersSent && !res.writableEnded) {
                try {
                    this.sendJson(
                        res,
                        500,
                        isMcpRoute ? rpcError(-32603, 'Internal error') : envelope('INTERNAL', 'Internal Server Error')
                    );
                } catch {
                    res.destroy();
                }
            } else if (!res.writableEnded) {
                res.destroy();
            }
        }
    }

    private async handleMcp(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        method: string,
        scope?: AgentTokenScope
    ): Promise<void> {
        if (method === 'DELETE') {
            const result = this.mcp.handleDelete({sessionId: firstHeader(req.headers['mcp-session-id'])});
            if (result.status === 204 || result.body === undefined) {
                this.sendEmpty(res, result.status, result.headers);
                return;
            }
            this.sendJson(res, result.status, result.body, result.headers);
            return;
        }
        if (method !== 'POST') {
            this.sendJson(res, 405, rpcError(-32600, 'Method Not Allowed'), {Allow: 'POST, DELETE'});
            return;
        }

        const bodyResult = await this.readJsonBody(req);
        if (!bodyResult.ok) {
            const code = bodyResult.kind === 'parse' ? -32700 : -32600;
            this.sendJson(res, bodyResult.status, rpcError(code, bodyResult.message));
            return;
        }

        const result = await this.mcp.handlePost(bodyResult.value, {
            sessionId: firstHeader(req.headers['mcp-session-id']),
            protocolVersion: firstHeader(req.headers['mcp-protocol-version'])
        }, scope);
        if (result.status === 204 || result.body === undefined) {
            this.sendEmpty(res, result.status, result.headers);
            return;
        }
        this.sendJson(res, result.status, result.body, result.headers);
    }

    private async handleRest(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        method: string,
        url: URL,
        scope?: AgentTokenScope
    ): Promise<void> {
        if (method !== 'GET' && method !== 'POST') {
            this.sendRestResult(res, await this.rest.handle(method, url, undefined, scope));
            return;
        }
        if (method === 'GET') {
            this.sendRestResult(res, await this.rest.handle('GET', url, undefined, scope));
            return;
        }

        const bodyResult = await this.readJsonBody(req);
        if (!bodyResult.ok) {
            this.sendJson(res, bodyResult.status, envelope('INVALID_ARGUMENT', bodyResult.message));
            return;
        }
        this.sendRestResult(res, await this.rest.handle('POST', url, bodyResult.value, scope));
    }

    private async readJsonBody(req: http.IncomingMessage): Promise<BodyReadResult> {
        const rawLength = req.headers['content-length'];
        const declaredLength = typeof rawLength === 'string' && rawLength.trim() !== '' ? Number(rawLength) : NaN;
        const hasTransferEncoding = req.headers['transfer-encoding'] !== undefined;
        const hasBody = hasTransferEncoding || (Number.isFinite(declaredLength) && declaredLength > 0);

        if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
            req.resume();
            return {ok: false, status: 413, kind: 'too-large', message: 'Request body exceeds 1 MiB limit'};
        }
        if (!hasBody) {
            return {ok: true, value: undefined};
        }
        if (!isJsonContentType(req.headers['content-type'])) {
            req.resume();
            return {ok: false, status: 415, kind: 'content-type', message: 'Content-Type must be application/json'};
        }

        return new Promise<BodyReadResult>((resolve) => {
            const chunks: Buffer[] = [];
            let total = 0;
            let settled = false;

            const finish = (result: BodyReadResult): void => {
                if (settled) return;
                settled = true;
                req.removeListener('data', onData);
                req.removeListener('end', onEnd);
                req.removeListener('error', onError);
                req.removeListener('aborted', onAborted);
                resolve(result);
            };
            const onData = (chunk: Buffer | string): void => {
                const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                total += buffer.length;
                if (total > MAX_BODY_BYTES) {
                    req.resume();
                    finish({ok: false, status: 413, kind: 'too-large', message: 'Request body exceeds 1 MiB limit'});
                    return;
                }
                chunks.push(buffer);
            };
            const onEnd = (): void => {
                const raw = Buffer.concat(chunks).toString('utf8');
                if (raw.trim() === '') {
                    finish({ok: true, value: undefined});
                    return;
                }
                try {
                    finish({ok: true, value: JSON.parse(raw)});
                } catch {
                    finish({ok: false, status: 400, kind: 'parse', message: 'Invalid JSON body'});
                }
            };
            const onError = (): void => {
                finish({ok: false, status: 400, kind: 'aborted', message: 'Failed to read request body'});
            };
            const onAborted = (): void => {
                finish({ok: false, status: 400, kind: 'aborted', message: 'Request aborted'});
            };

            req.on('data', onData);
            req.on('end', onEnd);
            req.on('error', onError);
            req.on('aborted', onAborted);
        });
    }

    private sendRestResult(res: http.ServerResponse, result: RestHttpResult): void {
        if (result.body === undefined) {
            this.sendEmpty(res, result.status, result.headers);
            return;
        }
        this.sendJson(res, result.status, result.body, result.headers);
    }

    private baseHeaders(extra?: Record<string, string>): Record<string, string> {
        return {'Cache-Control': 'no-store', ...(extra ?? {})};
    }

    private sendJson(
        res: http.ServerResponse,
        status: number,
        body: unknown,
        extraHeaders?: Record<string, string>
    ): void {
        if (res.headersSent || res.writableEnded) return;
        const payload = Buffer.from(JSON.stringify(body), 'utf8');
        res.writeHead(status, {
            ...this.baseHeaders(extraHeaders),
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length)
        });
        res.end(payload);
    }

    private sendEmpty(res: http.ServerResponse, status: number, extraHeaders?: Record<string, string>): void {
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(status, this.baseHeaders(extraHeaders));
        res.end();
    }
}
