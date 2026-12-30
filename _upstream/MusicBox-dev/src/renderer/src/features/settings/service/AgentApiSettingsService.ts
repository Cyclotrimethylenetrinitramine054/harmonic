/**
 * Agent / MCP 接口设置的 IPC 薄封装。
 *
 * 只访问 preload 暴露的 window.electronAPI.agentApi；旧版 preload 缺少命名空间或方法时，
 * 各方法返回 null（不抛异常），由控制器在设置页显示「不可用」并禁用控件。
 */

/** 令牌权限级别（与主进程 agent/contracts.ts 的 AgentTokenScope 对齐） */
export type AgentTokenScope = 'control' | 'admin';

/** 令牌轮换宽限状态（与主进程 agent/contracts.ts 的 AgentTokenGraceStatus 对齐；不含旧令牌） */
export interface AgentTokenGraceStatus {
    scope: AgentTokenScope;
    rotatedAt: string;
    expiresAt: string;
    remainingSeconds: number;
}

/** 设置页 IPC 返回的完整视图（字段与 src/main/agent/contracts.ts 的 AgentApiSettingsView 对齐） */
export interface AgentApiSettingsView {
    enabled: boolean;
    port: number;
    running: boolean;
    actualPort: number | null;
    mcpUrl: string | null;
    restBase: string | null;
    controlToken: string;
    adminToken: string;
    /** 当前处于宽限期的旧令牌状态（不含旧令牌）；无宽限期时为空数组 */
    tokenGrace?: AgentTokenGraceStatus[];
    /** 审计日志文件路径（<userData>/agent-audit.jsonl） */
    auditFile: string;
    error?: string;
}

/** 操作审计条目（字段与 src/main/agent/contracts.ts 的 AgentAuditEntry 对齐） */
export interface AgentAuditEntry {
    /** ISO 时间戳 */
    ts: string;
    tool: string;
    scope: AgentTokenScope | 'unknown';
    readOnly: boolean;
    ok: boolean;
    errorCode?: string;
    durationMs: number;
    /** 同一 clientRequestId 重放时标记 */
    replayed?: boolean;
    /** 脱敏后的参数摘要 */
    args?: unknown;
    /** 写操作执行前摘要 */
    before?: unknown;
    /** 执行后摘要 */
    result?: unknown;
}

export interface AgentApiSettingsPatch {
    enabled?: boolean;
    port?: number;
}

interface AgentApiNamespace {
    getSettings(): Promise<AgentApiSettingsView>;
    updateSettings(patch: AgentApiSettingsPatch): Promise<AgentApiSettingsView>;
    rotateToken(scope: AgentTokenScope, graceSeconds?: number): Promise<AgentApiSettingsView>;
    getAudit(limit?: number): Promise<AgentAuditEntry[]>;
}

interface ElectronApiWithAgentApi {
    agentApi?: Partial<AgentApiNamespace>;
}

/**
 * 取 preload 暴露的 agentApi 命名空间。
 *
 * 用结构化断言访问，避免依赖 global.d.ts 的声明顺序；四个方法都必须是函数，
 * 避免旧版 preload 暴露不完整对象时在调用处抛错。
 */
function getAgentApi(): AgentApiNamespace | null {
    if (typeof window === 'undefined') return null;

    const electronAPI = (window as unknown as {electronAPI?: ElectronApiWithAgentApi}).electronAPI;
    const agentApi = electronAPI?.agentApi;
    if (
        !agentApi
        || typeof agentApi.getSettings !== 'function'
        || typeof agentApi.updateSettings !== 'function'
        || typeof agentApi.rotateToken !== 'function'
        || typeof agentApi.getAudit !== 'function'
    ) {
        return null;
    }

    return agentApi as AgentApiNamespace;
}

class AgentApiSettingsService {
    /** 旧版 preload 未暴露完整的 agentApi 命名空间时为 false */
    isAvailable(): boolean {
        return getAgentApi() !== null;
    }

    async getSettings(): Promise<AgentApiSettingsView | null> {
        const agentApi = getAgentApi();
        if (!agentApi) return null;
        return await agentApi.getSettings();
    }

    async updateSettings(patch: AgentApiSettingsPatch): Promise<AgentApiSettingsView | null> {
        const agentApi = getAgentApi();
        if (!agentApi) return null;
        return await agentApi.updateSettings(patch);
    }

    async rotateToken(scope: AgentTokenScope, graceSeconds?: number): Promise<AgentApiSettingsView | null> {
        const agentApi = getAgentApi();
        if (!agentApi) return null;
        return graceSeconds === undefined
            ? await agentApi.rotateToken(scope)
            : await agentApi.rotateToken(scope, graceSeconds);
    }

    async getAudit(limit?: number): Promise<AgentAuditEntry[] | null> {
        const agentApi = getAgentApi();
        if (!agentApi) return null;
        const entries = await agentApi.getAudit(limit);
        return Array.isArray(entries) ? entries : [];
    }
}

export const agentApiSettingsService = new AgentApiSettingsService();
