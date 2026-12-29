/**
 * Agent API 鉴权（纯 Node）。
 *
 * - 仅允许回环地址：Host 必须严格等于 `127.0.0.1:<实际端口>`；
 * - 拒绝任何带 Origin 头的请求（不提供 CORS，不面向浏览器页面）；
 * - `Authorization: Bearer <token>`，对 SHA-256 摘要做 timingSafeEqual 比较。
 */

import * as crypto from 'crypto';
import type {IncomingMessage} from 'http';

export const LOOPBACK_HOST = '127.0.0.1';

export interface AuthResult {
    ok: boolean;
    status?: number;
    code?: 'UNAUTHORIZED' | 'FORBIDDEN';
    message?: string;
    headers?: Record<string, string>;
}

function digest(value: string): Buffer {
    return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function unauthorized(): AuthResult {
    return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        message: 'Unauthorized',
        headers: {'WWW-Authenticate': 'Bearer'}
    };
}

function forbidden(message: string): AuthResult {
    return {ok: false, status: 403, code: 'FORBIDDEN', message};
}

export class AgentAuth {
    private tokenDigest: Buffer;

    constructor(token: string) {
        this.tokenDigest = digest(token);
    }

    /** 轮换令牌：旧令牌在下一次请求立即失效 */
    setToken(token: string): void {
        this.tokenDigest = digest(token);
    }

    verify(req: IncomingMessage, actualPort: number): AuthResult {
        if (!Number.isInteger(actualPort) || actualPort <= 0) {
            return forbidden('Server is not ready');
        }

        const host = req.headers.host;
        if (typeof host !== 'string' || host !== `${LOOPBACK_HOST}:${actualPort}`) {
            return forbidden('Invalid Host header');
        }

        if (req.headers.origin !== undefined) {
            return forbidden('Origin header is not allowed');
        }

        const header = req.headers.authorization;
        if (typeof header !== 'string') {
            return unauthorized();
        }
        const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
        if (!match) {
            return unauthorized();
        }

        const presented = digest(match[1]);
        if (presented.length !== this.tokenDigest.length || !crypto.timingSafeEqual(presented, this.tokenDigest)) {
            return unauthorized();
        }
        return {ok: true};
    }
}
