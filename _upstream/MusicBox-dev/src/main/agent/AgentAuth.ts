/**
 * Agent API 鉴权（纯 Node）。
 *
 * - 仅允许回环地址：Host 必须严格等于 `127.0.0.1:<实际端口>`；
 * - 拒绝任何带 Origin 头的请求（不提供 CORS，不面向浏览器页面）；
 * - `Authorization: Bearer <token>`，对 SHA-256 摘要做 timingSafeEqual 比较；
 * - 双令牌（control / admin）：先比 admin 再比 control，命中后返回对应 scope；
 *   兼容旧单令牌构造（字符串）与 setToken() —— 单令牌按 admin 处理。
 * - 轮换宽限：宽限期内的旧令牌仍按原 scope 认证成功，并在结果里带 `grace`
 *   （scope / expiresAt / remainingSeconds）；到期后严格 401。
 */

import * as crypto from 'crypto';
import type {IncomingMessage} from 'http';
import type {AgentApiTokens, AgentTokenGraceMap, AgentTokenScope} from './contracts';

export const LOOPBACK_HOST = '127.0.0.1';
/** 宽限期旧令牌响应头：剩余秒数（向上取整） */
export const TOKEN_GRACE_HEADER_REMAINING = 'X-Agent-Token-Grace-Remaining-Seconds';
/** 宽限期旧令牌响应头：到期时间（ISO 8601） */
export const TOKEN_GRACE_HEADER_EXPIRES_AT = 'X-Agent-Token-Grace-Expires-At';

/** 旧令牌在宽限期内通过认证时的标记 */
export interface AuthGraceInfo {
    scope: AgentTokenScope;
    /** ISO 8601 到期时间 */
    expiresAt: string;
    /** 剩余秒数（向上取整，>= 1） */
    remainingSeconds: number;
}

export interface AuthResult {
    ok: boolean;
    status?: number;
    code?: 'UNAUTHORIZED' | 'FORBIDDEN';
    message?: string;
    headers?: Record<string, string>;
    scope?: AgentTokenScope;
    /** 仅当本次请求使用宽限期内的旧令牌时出现 */
    grace?: AuthGraceInfo;
}

export interface AgentAuthOptions {
    /** 初始宽限记录（可选） */
    grace?: AgentTokenGraceMap;
    /** 时钟注入（测试用；默认系统时间） */
    now?: () => Date;
}

interface GraceCandidate {
    scope: AgentTokenScope;
    digest: Buffer;
    expiresAt: string;
    expiresAtMs: number;
}

/** 由认证结果生成宽限期响应头（由 AgentApiServer 写入成功响应） */
export function buildGraceHeaders(grace: AuthGraceInfo): Record<string, string> {
    return {
        [TOKEN_GRACE_HEADER_REMAINING]: String(grace.remainingSeconds),
        [TOKEN_GRACE_HEADER_EXPIRES_AT]: grace.expiresAt
    };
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
    private graceCandidates: GraceCandidate[] = [];
    private readonly now: () => Date;

    constructor(tokens: AgentApiTokens | string, options: AgentAuthOptions = {}) {
        this.now = options.now ?? (() => new Date());
        if (typeof tokens === 'string') {
            // 旧单令牌兼容：视为 admin（control 与 admin 相同，verify 先命中 admin）
            this.adminDigest = digest(tokens);
            this.controlDigest = this.adminDigest;
        } else {
            this.adminDigest = digest(tokens.admin);
            this.controlDigest = digest(tokens.control);
        }
        this.setGrace(options.grace);
    }

    /** 更新双令牌（新 API）与宽限记录；未传 grace 时清空宽限（旧令牌立即失效） */
    setTokens(tokens: AgentApiTokens, grace?: AgentTokenGraceMap): void {
        this.adminDigest = digest(tokens.admin);
        this.controlDigest = digest(tokens.control);
        this.setGrace(grace);
    }

    /** 更新宽限记录；非法/已过期记录被忽略（不抛异常） */
    setGrace(grace?: AgentTokenGraceMap): void {
        const candidates: GraceCandidate[] = [];
        if (grace && typeof grace === 'object') {
            const nowMs = this.now().getTime();
            for (const scope of ['control', 'admin'] as const) {
                const entry = grace[scope];
                if (!entry || typeof entry !== 'object') continue;
                if (typeof entry.token !== 'string' || entry.token.length === 0) continue;
                if (typeof entry.expiresAt !== 'string') continue;
                const expiresAtMs = Date.parse(entry.expiresAt);
                if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) continue;
                candidates.push({
                    scope,
                    digest: digest(entry.token),
                    expiresAt: entry.expiresAt,
                    expiresAtMs
                });
            }
        }
        this.graceCandidates = candidates;
    }

    /** @deprecated 旧单令牌 API；保留兼容：把 admin/control 都更新为该令牌（等价单令牌模式） */
    setToken(token: string): void {
        this.adminDigest = digest(token);
        this.controlDigest = this.adminDigest;
        this.graceCandidates = [];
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

        // 宽限期旧令牌：到期后严格 401（每个候选都比较，命中后仍需检查到期时间）
        const nowMs = this.now().getTime();
        for (const candidate of this.graceCandidates) {
            const matches = presented.length === candidate.digest.length &&
                crypto.timingSafeEqual(presented, candidate.digest);
            if (!matches) continue;
            if (nowMs >= candidate.expiresAtMs) continue;
            const remainingSeconds = Math.ceil((candidate.expiresAtMs - nowMs) / 1000);
            if (remainingSeconds <= 0) continue;
            return {
                ok: true,
                scope: candidate.scope,
                grace: {
                    scope: candidate.scope,
                    expiresAt: candidate.expiresAt,
                    remainingSeconds
                }
            };
        }
        return unauthorized();
    }
}
