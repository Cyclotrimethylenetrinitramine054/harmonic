/**
 * 渲染端 Agent 命令错误（纯数据结构，不依赖 Electron / DOM，便于纯 Node 单测）。
 *
 * `code` 与主进程 ToolRegistry / RestRouter 的错误码保持一致，由 AgentCommandService 原样回给桥。
 */
export class AgentCommandError extends Error {
    readonly code: string;
    readonly details?: unknown;

    constructor(code: string, message: string, details?: unknown) {
        super(message);
        this.name = 'AgentCommandError';
        this.code = code;
        this.details = details;
    }
}
