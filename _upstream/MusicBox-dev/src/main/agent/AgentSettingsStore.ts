/**
 * Agent API 持久化配置（纯 Node，<userData>/agent-api-settings.json）。
 *
 * version 2：两枚令牌（control / admin），权限分级见 ToolRegistry.requiredScope：
 * - 首次读取不存在：生成默认配置（启用、默认端口 39821、两枚 32 字节随机 base64url 令牌）并落盘；
 * - 旧 version 1（单 token）迁移：旧令牌沿用为 admin（避免已配置客户端失效），另生成新 control 令牌；
 * - 令牌轮换可选宽限期（graceSeconds 0..3600，默认 0 = 旧令牌立即失效）：
 *   宽限记录（旧令牌 + 到期时间）以可选字段 `grace` 持久化在配置文件中（v2 向后兼容）；
 *   到期后读取/轮换时自动清理；旧令牌只存配置，不进日志/审计/发现文件；
 * - 文件损坏/字段非法：原文件备份为 `.bak` 后回退默认配置（重新生成令牌）；
 * - 所有写入都走 tmp + rename 原子替换，不打印令牌。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
    AgentApiSettingsRecord,
    AgentApiTokens,
    AgentTokenGraceMap,
    AgentTokenGraceRecord,
    AgentTokenScope
} from './contracts';

export const AGENT_API_SETTINGS_FILE = 'agent-api-settings.json';
export const AGENT_API_DEFAULT_PORT = 39821;
export const AGENT_API_MIN_PORT = 1024;
export const AGENT_API_MAX_PORT = 65535;
export const AGENT_TOKEN_SCOPES: readonly AgentTokenScope[] = ['control', 'admin'];
/** 轮换宽限期上限（秒）：1 小时 */
export const AGENT_TOKEN_GRACE_MAX_SECONDS = 3600;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface AgentSettingsPatch {
    enabled?: boolean;
    port?: number;
}

export interface AgentRotateTokenOptions {
    /** 旧令牌保留秒数（整数 0..3600；0/省略 = 立即失效） */
    graceSeconds?: number;
}

export interface AgentSettingsStoreOptions {
    now?: () => Date;
}

function generateToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

function generateDistinctTokens(): AgentApiTokens {
    let control = generateToken();
    let admin = generateToken();
    let attempts = 0;
    while (admin === control && attempts < 5) {
        admin = generateToken();
        attempts += 1;
    }
    return {control, admin};
}

export function validateAgentApiPort(port: unknown): number {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < AGENT_API_MIN_PORT || port > AGENT_API_MAX_PORT) {
        throw new RangeError(`Port must be an integer between ${AGENT_API_MIN_PORT} and ${AGENT_API_MAX_PORT}`);
    }
    return port;
}

export function validateAgentTokenScope(scope: unknown): AgentTokenScope {
    if (scope === 'control' || scope === 'admin') return scope;
    throw new TypeError(`Token scope must be one of: ${AGENT_TOKEN_SCOPES.join(', ')}`);
}

/** 校验宽限秒数：必须是 0..3600 的整数 */
export function validateAgentTokenGraceSeconds(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > AGENT_TOKEN_GRACE_MAX_SECONDS) {
        throw new RangeError(`graceSeconds must be an integer between 0 and ${AGENT_TOKEN_GRACE_MAX_SECONDS}`);
    }
    return value;
}

/**
 * 解析 rotateToken 的可选宽限参数：
 * 省略 / 0 = 立即失效；支持直接传数字或 `{graceSeconds}` 对象。
 */
export function parseAgentTokenGraceSeconds(options: unknown): number {
    if (options === undefined) return 0;
    if (typeof options === 'number') return validateAgentTokenGraceSeconds(options);
    if (options && typeof options === 'object' && !Array.isArray(options)) {
        const graceSeconds = (options as {graceSeconds?: unknown}).graceSeconds;
        if (graceSeconds === undefined) return 0;
        return validateAgentTokenGraceSeconds(graceSeconds);
    }
    throw new TypeError('rotateToken options must be a number or an object {graceSeconds}');
}

function isValidToken(value: unknown): value is string {
    return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function isValidGraceRecord(value: unknown): value is AgentTokenGraceRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return isValidToken(record.token) &&
        isValidIsoTimestamp(record.rotatedAt) &&
        isValidIsoTimestamp(record.expiresAt);
}

function isValidGraceMap(value: unknown): value is AgentTokenGraceMap {
    if (value === undefined) return true;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (key !== 'control' && key !== 'admin') return false;
    }
    if (record.control !== undefined && !isValidGraceRecord(record.control)) return false;
    if (record.admin !== undefined && !isValidGraceRecord(record.admin)) return false;
    return true;
}

function isValidV2Record(value: unknown): value is AgentApiSettingsRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const tokens = record.tokens as Record<string, unknown> | undefined;
    return record.version === 2 &&
        typeof record.enabled === 'boolean' &&
        typeof record.port === 'number' && Number.isInteger(record.port) &&
        record.port >= AGENT_API_MIN_PORT && record.port <= AGENT_API_MAX_PORT &&
        !!tokens && typeof tokens === 'object' && !Array.isArray(tokens) &&
        isValidToken(tokens.control) && isValidToken(tokens.admin) &&
        tokens.control !== tokens.admin &&
        isValidGraceMap(record.grace) &&
        typeof record.createdAt === 'string' && record.createdAt.length > 0 &&
        typeof record.updatedAt === 'string' && record.updatedAt.length > 0;
}

interface LegacyV1Record {
    version: 1;
    enabled: boolean;
    port: number;
    token: string;
    createdAt: string;
    updatedAt: string;
}

function isValidV1Record(value: unknown): value is LegacyV1Record {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.version === 1 &&
        typeof record.enabled === 'boolean' &&
        typeof record.port === 'number' && Number.isInteger(record.port) &&
        record.port >= AGENT_API_MIN_PORT && record.port <= AGENT_API_MAX_PORT &&
        isValidToken(record.token) &&
        typeof record.createdAt === 'string' && record.createdAt.length > 0 &&
        typeof record.updatedAt === 'string' && record.updatedAt.length > 0;
}

function cloneRecord(record: AgentApiSettingsRecord): AgentApiSettingsRecord {
    const copy: AgentApiSettingsRecord = {...record, tokens: {...record.tokens}};
    if (record.grace) {
        const grace: AgentTokenGraceMap = {};
        if (record.grace.control) grace.control = {...record.grace.control};
        if (record.grace.admin) grace.admin = {...record.grace.admin};
        copy.grace = grace;
    }
    return copy;
}

/** 清理已到期的宽限记录；返回是否发生变化（不修改入参） */
function pruneExpiredGrace(record: AgentApiSettingsRecord, nowMs: number): {record: AgentApiSettingsRecord; changed: boolean} {
    if (!record.grace) return {record, changed: false};
    let changed = false;
    const grace: AgentTokenGraceMap = {};
    for (const scope of AGENT_TOKEN_SCOPES) {
        const entry = record.grace[scope];
        if (!entry) continue;
        if (Date.parse(entry.expiresAt) <= nowMs) {
            changed = true;
            continue;
        }
        grace[scope] = {...entry};
    }
    if (!changed) return {record, changed: false};
    const next = cloneRecord(record);
    if (grace.control || grace.admin) next.grace = grace;
    else delete next.grace;
    return {record: next, changed: true};
}

export class AgentSettingsStore {
    readonly filePath: string;
    private readonly now: () => Date;

    constructor(userDataDir: string, options: AgentSettingsStoreOptions = {}) {
        this.filePath = path.join(userDataDir, AGENT_API_SETTINGS_FILE);
        this.now = options.now ?? (() => new Date());
    }

    load(): AgentApiSettingsRecord {
        let raw: string | null = null;
        try {
            raw = fs.readFileSync(this.filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(`⚠️ Agent API 配置读取失败，回退默认: ${(error as Error).message}`);
            }
            return this.persist(this.createDefault());
        }

        try {
            const parsed = JSON.parse(raw) as unknown;
            if (isValidV2Record(parsed)) {
                const current = cloneRecord(parsed);
                const pruned = pruneExpiredGrace(current, this.now().getTime());
                return pruned.changed ? this.persist(pruned.record) : pruned.record;
            }
            if (isValidV1Record(parsed)) {
                // v1 → v2：旧令牌保留为 admin；control 是新生成的（旧客户端仍可用全部旧能力）
                const migrated: AgentApiSettingsRecord = {
                    version: 2,
                    enabled: parsed.enabled,
                    port: parsed.port,
                    tokens: {control: generateToken(), admin: parsed.token},
                    createdAt: parsed.createdAt,
                    updatedAt: this.now().toISOString()
                };
                if (migrated.tokens.control === migrated.tokens.admin) {
                    migrated.tokens.control = generateToken();
                }
                console.log('🔐 Agent API 配置已从 v1 迁移到 v2（旧令牌保留为 admin，新生成 control 令牌）');
                return this.persist(migrated);
            }
            console.warn('⚠️ Agent API 配置字段非法，已备份为 .bak 并回退默认');
        } catch {
            console.warn('⚠️ Agent API 配置 JSON 损坏，已备份为 .bak 并回退默认');
        }

        this.backupCorrupt(raw);
        return this.persist(this.createDefault());
    }

    update(patch: AgentSettingsPatch): AgentApiSettingsRecord {
        if (!patch || typeof patch !== 'object') {
            throw new TypeError('Invalid settings patch');
        }
        const current = this.load();
        const next = cloneRecord(current);
        if (patch.enabled !== undefined) {
            if (typeof patch.enabled !== 'boolean') {
                throw new TypeError('enabled must be a boolean');
            }
            next.enabled = patch.enabled;
        }
        if (patch.port !== undefined) {
            next.port = validateAgentApiPort(patch.port);
        }
        if (next.enabled === current.enabled && next.port === current.port) {
            return current;
        }
        next.updatedAt = this.now().toISOString();
        return this.persist(next);
    }

    /**
     * 轮换指定权限级别的令牌。
     * @param options 省略/0 = 旧令牌立即失效；数字或 {graceSeconds} 为旧令牌保留的宽限秒数（0..3600）。
     *   同一 scope 再次轮换会覆盖其旧宽限记录；graceSeconds=0 会清除该 scope 的宽限记录。
     */
    rotateToken(scope: unknown, options?: number | AgentRotateTokenOptions): AgentApiSettingsRecord {
        const targetScope = validateAgentTokenScope(scope);
        const graceSeconds = parseAgentTokenGraceSeconds(options);
        const current = this.load();
        const next = cloneRecord(current);
        const previousToken = next.tokens[targetScope];
        const otherScope: AgentTokenScope = targetScope === 'control' ? 'admin' : 'control';
        const forbidden = new Set<string>([previousToken, next.tokens[otherScope]]);
        if (next.grace?.control) forbidden.add(next.grace.control.token);
        if (next.grace?.admin) forbidden.add(next.grace.admin.token);
        let rotated = generateToken();
        for (let attempts = 0; forbidden.has(rotated) && attempts < 5; attempts += 1) {
            rotated = generateToken();
        }
        next.tokens[targetScope] = rotated;

        const now = this.now();
        if (graceSeconds > 0) {
            const nowMs = now.getTime();
            const grace: AgentTokenGraceMap = next.grace ? {...next.grace} : {};
            grace[targetScope] = {
                token: previousToken,
                rotatedAt: now.toISOString(),
                expiresAt: new Date(nowMs + graceSeconds * 1000).toISOString()
            };
            next.grace = grace;
        } else if (next.grace) {
            delete next.grace[targetScope];
            if (!next.grace.control && !next.grace.admin) delete next.grace;
        }
        next.updatedAt = now.toISOString();
        return this.persist(next);
    }

    private createDefault(): AgentApiSettingsRecord {
        const timestamp = this.now().toISOString();
        return {
            version: 2,
            enabled: true,
            port: AGENT_API_DEFAULT_PORT,
            tokens: generateDistinctTokens(),
            createdAt: timestamp,
            updatedAt: timestamp
        };
    }

    private backupCorrupt(raw: string): void {
        try {
            fs.mkdirSync(path.dirname(this.filePath), {recursive: true});
            fs.writeFileSync(`${this.filePath}.bak`, raw, {encoding: 'utf8', mode: 0o600});
        } catch (error) {
            console.warn(`⚠️ Agent API 损坏配置备份失败: ${(error as Error).message}`);
        }
    }

    private persist(record: AgentApiSettingsRecord): AgentApiSettingsRecord {
        fs.mkdirSync(path.dirname(this.filePath), {recursive: true});
        const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {encoding: 'utf8', mode: 0o600});
            fs.renameSync(tmpPath, this.filePath);
        } catch (error) {
            try {
                fs.unlinkSync(tmpPath);
            } catch {
                /* tmp 可能尚未创建，忽略 */
            }
            throw error;
        }
        return record;
    }
}
