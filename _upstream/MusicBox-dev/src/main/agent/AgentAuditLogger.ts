/**
 * Agent API 操作审计（纯 Node，<userData>/agent-audit.jsonl）。
 *
 * - 每次已知工具调用结束由 ToolRegistry 的 observer 触发 recordCall()，追加一行 JSONL；
 * - 参数/结果先脱敏：去掉令牌/密钥类键、截断长文本、绝对路径只保留文件名；不写 Authorization/令牌/完整歌词；
 * - 播放类写操作记录执行前后的摘要（before 由 ToolRegistry.beforeCall 钩子提供；result 自动摘要）；
 * - 单文件超过 2 MiB 轮转，保留 3 个历史文件；写入失败只 warn，不影响工具调用结果。
 * - readRecent(limit) 返回最近 N 条（新的在前），供设置页「最近操作」展示。
 */

import * as fs from 'fs';
import * as path from 'path';
import type {AgentAuditEntry} from './contracts';
import type {ToolCallObserverEvent} from './ToolRegistry';

export const AGENT_AUDIT_FILE = 'agent-audit.jsonl';
export const AGENT_AUDIT_MAX_BYTES = 2 * 1024 * 1024;
export const AGENT_AUDIT_MAX_BACKUPS = 3;

const MAX_STRING = 120;
const MAX_KEYS = 12;
const MAX_ITEMS = 5;
const MAX_DEPTH = 3;
const SENSITIVE_KEY = /token|authorization|password|secret|credential|api[_-]?key/i;

function basename(filePath: string): string {
    const parts = filePath.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

function isAbsolutePathLike(value: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

function truncate(value: string, max = MAX_STRING): string {
    if (value.length <= max) return value;
    return `${value.slice(0, Math.max(0, max - 3))}...`;
}

/** 递归脱敏；仅用于审计摘要，不影响工具真实返回。 */
export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
        if (isAbsolutePathLike(value)) return basename(value);
        return truncate(value);
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return `[Array(${value.length})]`;
        const items = value.slice(0, MAX_ITEMS).map(item => sanitizeAuditValue(item, depth + 1));
        if (value.length > MAX_ITEMS) items.push(`...(+${value.length - MAX_ITEMS} more)`);
        return items;
    }
    if (typeof value === 'object') {
        if (depth >= MAX_DEPTH) return '[Object]';
        const source = value as Record<string, unknown>;
        const output: Record<string, unknown> = {};
        const keys = Object.keys(source).filter(key => !SENSITIVE_KEY.test(key));
        for (const key of keys.slice(0, MAX_KEYS)) {
            output[key] = sanitizeAuditValue(source[key], depth + 1);
        }
        if (keys.length > MAX_KEYS) {
            output['...'] = `+${keys.length - MAX_KEYS} more keys`;
        }
        return output;
    }
    return truncate(String(value));
}

function summarizePlaybackState(raw: unknown): Record<string, unknown> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const state = raw as Record<string, unknown>;
    const current = state.current && typeof state.current === 'object'
        ? state.current as Record<string, unknown>
        : null;
    const currentText = current
        ? [current.title, current.artist].filter(part => typeof part === 'string' && part).map(part => truncate(String(part), 60)).join(' - ')
        : null;
    const summary: Record<string, unknown> = {
        isPlaying: state.isPlaying === true,
        current: currentText || null,
        currentIndex: typeof state.currentIndex === 'number' ? state.currentIndex : -1,
        queueLength: typeof state.queueLength === 'number' ? state.queueLength : 0,
        mode: typeof state.mode === 'string' ? state.mode : undefined,
        volume: typeof state.volume === 'number' ? state.volume : undefined,
        position: typeof state.position === 'number' ? Math.round(state.position * 10) / 10 : undefined
    };
    if (typeof state.revision === 'number') summary.revision = state.revision;
    if (typeof state.upcomingCount === 'number') summary.upcomingCount = state.upcomingCount;
    return summary;
}

function summarizeRadio(radio: unknown): Record<string, unknown> | undefined {
    if (!radio || typeof radio !== 'object' || Array.isArray(radio)) return undefined;
    const r = radio as Record<string, unknown>;
    return {
        applied: r.applied === true,
        explore: typeof r.explore === 'number' ? r.explore : undefined,
        poolCount: typeof r.poolCount === 'number' ? r.poolCount : undefined,
        chainCount: typeof r.chainCount === 'number' ? r.chainCount : undefined,
        ...(typeof r.reason === 'string' ? {reason: r.reason} : {})
    };
}

function summarizeAnalysis(analysis: unknown): Record<string, unknown> | undefined {
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return undefined;
    const a = analysis as Record<string, unknown>;
    return {
        started: a.started === true,
        ...(typeof a.reason === 'string' ? {reason: a.reason} : {})
    };
}

function summarizeResult(data: unknown): unknown {
    if (data === undefined) return undefined;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return sanitizeAuditValue(data, 0);
    }
    const d = data as Record<string, unknown>;

    if (d.state && typeof d.state === 'object' && !Array.isArray(d.state)) {
        return {
            ...(summarizePlaybackState(d.state) ?? {}),
            ...(typeof d.queueMode === 'string' ? {queueMode: d.queueMode} : {}),
            ...(typeof d.operationId === 'string' ? {operationId: d.operationId} : {}),
            ...(d.radio !== undefined ? {radio: summarizeRadio(d.radio)} : {}),
            ...(Array.isArray(d.missingTrackIds) ? {missingTrackIds: d.missingTrackIds.length} : {}),
            ...(Array.isArray(d.warnings) ? {warnings: sanitizeAuditValue(d.warnings, 0)} : {})
        };
    }
    if ('isPlaying' in d && 'queueLength' in d) {
        return summarizePlaybackState(d);
    }
    if (Array.isArray(d.added) && Array.isArray(d.failed)) {
        return {
            added: d.added.length,
            existing: Array.isArray(d.existing) ? d.existing.length : 0,
            failed: d.failed.length,
            outsideRegisteredFolders: Array.isArray(d.outsideRegisteredFolders) ? d.outsideRegisteredFolders.length : 0,
            analysis: summarizeAnalysis(d.analysis)
        };
    }
    if (typeof d.folderPath === 'string' && typeof d.addedCount === 'number') {
        return {
            folder: sanitizeAuditValue(d.folderPath),
            registered: d.registered === true,
            addedCount: d.addedCount,
            totalCountAfter: d.totalCountAfter,
            analysis: summarizeAnalysis(d.analysis)
        };
    }
    if (typeof d.operationId === 'string' && typeof d.status === 'string') {
        return {
            operationId: d.operationId,
            status: d.status,
            ...(typeof d.method === 'string' ? {tool: d.method} : {}),
            ...(d.state !== undefined ? {state: summarizePlaybackState(d.state)} : {}),
            ...(d.radio !== undefined ? {radio: summarizeRadio(d.radio)} : {}),
            ...(d.error && typeof d.error === 'object' ? {errorCode: (d.error as Record<string, unknown>).code} : {})
        };
    }
    if (typeof d.started === 'boolean' && d.status && typeof d.status === 'object') {
        const status = d.status as Record<string, unknown>;
        return {
            started: d.started,
            running: status.running === true,
            phase: typeof status.phase === 'string' ? status.phase : undefined
        };
    }

    const sanitized = sanitizeAuditValue(d, 0);
    try {
        const serialized = JSON.stringify(sanitized);
        if (serialized.length > 400) return truncate(serialized, 400);
    } catch {
        return '[unserializable]';
    }
    return sanitized;
}

export interface AgentAuditLoggerOptions {
    maxBytes?: number;
    maxBackups?: number;
}

export class AgentAuditLogger {
    readonly filePath: string;
    private readonly maxBytes: number;
    private readonly maxBackups: number;

    constructor(userDataDir: string, options: AgentAuditLoggerOptions = {}) {
        this.filePath = path.join(userDataDir, AGENT_AUDIT_FILE);
        this.maxBytes = options.maxBytes ?? AGENT_AUDIT_MAX_BYTES;
        this.maxBackups = options.maxBackups ?? AGENT_AUDIT_MAX_BACKUPS;
    }

    /** 由 ToolRegistry 的 observer 调用：构造并追加一条审计记录。 */
    recordCall(event: ToolCallObserverEvent): void {
        const entry: AgentAuditEntry = {
            ts: new Date().toISOString(),
            tool: event.tool,
            scope: event.scope,
            readOnly: event.readOnly,
            ok: event.ok,
            durationMs: Math.max(0, Math.round(event.durationMs))
        };
        const errorCode = event.errorCode ?? event.error?.code;
        if (errorCode) entry.errorCode = errorCode;
        if (event.replayed) entry.replayed = true;
        if (event.args && Object.keys(event.args).length > 0) {
            entry.args = sanitizeAuditValue(event.args, 0);
        }
        if (event.before !== undefined) {
            entry.before = sanitizeAuditValue(event.before, 0);
        }
        if (event.ok) {
            const result = summarizeResult(event.data);
            if (result !== undefined) entry.result = result;
        }
        this.append(entry);
    }

    /** 最近 N 条（新的在前）；只读当前文件，跳过损坏行。 */
    readRecent(limit = 20): AgentAuditEntry[] {
        const count = Math.max(1, Math.min(100, Math.floor(Number.isFinite(limit) ? limit : 20)));
        let raw: string;
        try {
            raw = fs.readFileSync(this.filePath, 'utf8');
        } catch {
            return [];
        }
        const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
        const entries: AgentAuditEntry[] = [];
        for (let index = lines.length - 1; index >= 0 && entries.length < count; index -= 1) {
            try {
                const parsed = JSON.parse(lines[index]) as AgentAuditEntry;
                if (parsed && typeof parsed.tool === 'string' && typeof parsed.ts === 'string') {
                    entries.push(parsed);
                }
            } catch {
                // 跳过损坏行
            }
        }
        return entries;
    }

    private append(entry: AgentAuditEntry): void {
        let line: string;
        try {
            line = JSON.stringify(entry);
        } catch {
            return;
        }
        try {
            fs.mkdirSync(path.dirname(this.filePath), {recursive: true});
            this.rotateIfNeeded(Buffer.byteLength(line, 'utf8') + 1);
            fs.appendFileSync(this.filePath, `${line}\n`, {encoding: 'utf8', mode: 0o600});
        } catch (error) {
            console.warn('⚠️ Agent 审计日志写入失败:', error instanceof Error ? error.message : String(error));
        }
    }

    private rotateIfNeeded(incomingBytes: number): void {
        let size = 0;
        try {
            size = fs.statSync(this.filePath).size;
        } catch {
            return;
        }
        if (size + incomingBytes <= this.maxBytes) return;

        try {
            fs.rmSync(`${this.filePath}.${this.maxBackups}`, {force: true});
        } catch {
            /* 忽略 */
        }
        for (let index = this.maxBackups - 1; index >= 1; index -= 1) {
            const from = `${this.filePath}.${index}`;
            const to = `${this.filePath}.${index + 1}`;
            try {
                if (fs.existsSync(from)) fs.renameSync(from, to);
            } catch {
                /* 忽略单个历史文件轮转失败 */
            }
        }
        try {
            if (fs.existsSync(this.filePath)) fs.renameSync(this.filePath, `${this.filePath}.1`);
        } catch {
            /* 忽略 */
        }
    }
}
