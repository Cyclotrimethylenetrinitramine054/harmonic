/**
 * Agent / MCP 接口设置的 IPC 薄封装。
 *
 * 只访问 preload 暴露的 window.electronAPI.agentApi；旧版 preload 没有该命名空间时，
 * 各方法返回 null（不抛异常），由控制器在设置页显示「不可用」并禁用控件。
 */

/** 设置页 IPC 返回的完整视图（字段与 src/main/agent/contracts.ts 的 AgentApiSettingsView 对齐） */
export interface AgentApiSettingsView {
    enabled: boolean;
    port: number;
    running: boolean;
    actualPort: number | null;
    mcpUrl: string | null;
    restBase: string | null;
    token: string;
    error?: string;
}

export interface AgentApiSettingsPatch {
    enabled?: boolean;
    port?: number;
}

interface AgentApiNamespace {
    getSettings(): Promise<AgentApiSettingsView>;
    updateSettings(patch: AgentApiSettingsPatch): Promise<AgentApiSettingsView>;
    rotateToken(): Promise<AgentApiSettingsView>;
}

interface ElectronApiWithAgentApi {
    agentApi?: Partial<AgentApiNamespace>;
}

/**
 * 取 preload 暴露的 agentApi 命名空间。
 *
 * W3 尚未在 global.d.ts 的 ElectronAPI 上补类型时用结构化断言访问；三个方法都必须是函数，
 * 避免旧版 preload 暴露空对象时在调用处抛错。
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
    ) {
        return null;
    }

    return agentApi as AgentApiNamespace;
}

class AgentApiSettingsService {
    /** 旧版 preload 未暴露 agentApi 命名空间时为 false */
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

    async rotateToken(): Promise<AgentApiSettingsView | null> {
        const agentApi = getAgentApi();
        if (!agentApi) return null;
        return await agentApi.rotateToken();
    }
}

export const agentApiSettingsService = new AgentApiSettingsService();
