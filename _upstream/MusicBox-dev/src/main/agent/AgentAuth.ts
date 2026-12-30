/**
 * Agent API 鉴权（纯 Node）。
 *
 * - 仅允许回环地址：Host 必须严格等于 `127.0.0.1:<实际端口>`；
 * - 拒绝任何带 Origin 头的请求（不提供 CORS，不面向浏览器页面）；
 * - `Authorization: Bearer <token>`，对 SHA-256 摘要做 timingSafeEqual 比较；
 * - 双令牌（control / admin）：先比 admin 再比 control，命中后返回对应 scope；
 *   兼容旧单令牌构造（字符串）与 setToken() —— 单令牌按 admin 处理。
 */

import * as crypto from 'crypto';
import type {IncomingMessage} from 'http';
import type {AgentApiTokens, AgentTokenScope} from './contracts';

export const LOOPBACK_HOST = '127.0.0.1';

export interface AuthResult {
    ok: boolean;
    status?: number;
    code?: 'UNAUTHORIZED' | 'FORBIDDEN';
    message?: string;
    headers?: Record<string, string>;
    scope?: AgentTokenScope;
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
    private adminDigest: Buffer;
    private controlDigest: Buffer;

    constructor(tokens: AgentApiTokens | string) {
        if (typeof tokens === 'string') {
            // 旧单令牌兼容：视为 admin（control 与 admin 相同，verify 先命中 admin）
            this.adminDigest = digest(tokens);
            this.controlDigest = this.adminDigest;
        } else {
            this.adminDigest = digest(tokens.admin);
            this.controlDigest = digest(tokens.control);
        }
    }

    /** 更新双令牌（新 API）；旧令牌在下一次请求立即失效 */
    setTokens(tokens: AgentApiTokens): void {
        this.adminDigest = digest(tokens.admin);
        this.controlDigest = digest(tokens.control);
    }

    /** @deprecated 旧单令牌 API；保留兼容：把 admin/control 都更新为该令牌（等价单令牌模式） */
    setToken(token: string): void {
        this.adminDigest = digest(token);
        this.controlDigest = this.adminDigest;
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
        if (presented.length === this.adminDigest.length && presented.length === this.controlDigest.length) {
            // 两枚令牌都参与比较（不短路），命中 admin 优先（两令牌相同 → 视为 admin）
            const isAdmin = crypto.timingSafeEqual(presented, this.adminDigest);
            const isControl = crypto.timingSafeEqual(presented, this.controlDigest);
            if (isAdmin) {
                return {ok: true, scope: 'admin'};
            }
            if (isControl) {
                return {ok: true, scope: 'control'};
            }
        }
        return unauthorized();
    }
}
