/**
 * Agent API 持久化配置（纯 Node，<userData>/agent-api-settings.json）。
 *
 * - 首次读取不存在：生成默认配置（启用、默认端口 39821、32 字节随机 base64url 令牌）并落盘；
 * - 文件损坏/字段非法：原文件备份为 `.bak` 后回退默认配置（重新生成令牌）；
 * - 所有写入都走 tmp + rename 原子替换，不打印令牌。
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {AgentApiSettingsRecord} from './contracts';

export const AGENT_API_SETTINGS_FILE = 'agent-api-settings.json';
export const AGENT_API_DEFAULT_PORT = 39821;
export const AGENT_API_MIN_PORT = 1024;
export const AGENT_API_MAX_PORT = 65535;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface AgentSettingsPatch {
    enabled?: boolean;
    port?: number;
}

export interface AgentSettingsStoreOptions {
    now?: () => Date;
}

function generateToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

export function validateAgentApiPort(port: unknown): number {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < AGENT_API_MIN_PORT || port > AGENT_API_MAX_PORT) {
        throw new RangeError(`Port must be an integer between ${AGENT_API_MIN_PORT} and ${AGENT_API_MAX_PORT}`);
    }
    return port;
}

function isValidRecord(value: unknown): value is AgentApiSettingsRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.version === 1 &&
        typeof record.enabled === 'boolean' &&
        typeof record.port === 'number' && Number.isInteger(record.port) &&
        record.port >= AGENT_API_MIN_PORT && record.port <= AGENT_API_MAX_PORT &&
        typeof record.token === 'string' && TOKEN_PATTERN.test(record.token) &&
        typeof record.createdAt === 'string' && record.createdAt.length > 0 &&
        typeof record.updatedAt === 'string' && record.updatedAt.length > 0;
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
            if (isValidRecord(parsed)) {
                return {...parsed};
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
        const next: AgentApiSettingsRecord = {...current};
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

    rotateToken(): AgentApiSettingsRecord {
        const current = this.load();
        const next: AgentApiSettingsRecord = {
            ...current,
            token: generateToken(),
            updatedAt: this.now().toISOString()
        };
        return this.persist(next);
    }

    private createDefault(): AgentApiSettingsRecord {
        const timestamp = this.now().toISOString();
        return {
            version: 1,
            enabled: true,
            port: AGENT_API_DEFAULT_PORT,
            token: generateToken(),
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
