/**
 * Agent / MCP 客户端配置片段生成（纯函数，无 DOM / Electron 依赖，便于单测）。
 *
 * - JSON：通用 MCP 客户端配置（mcpServers.harmonic），默认使用控制令牌；
 * - YAML：DSH（@deepseek-ai/dsh-mcp-client）配置条目，字段与本机 cordis.patch.yml 及 docs/34 示例一致。
 *   url 必须由调用方传入实际监听地址（端口回退后为 actualPort 对应的 mcpUrl）。
 */

export type AgentApiTokenChoice = 'control' | 'admin';

export interface AgentApiClientConfigInput {
    /** 实际监听的 MCP 端点（http://127.0.0.1:<actualPort>/mcp） */
    mcpUrl: string;
    controlToken: string;
    adminToken: string;
}

/** DSH MCP 客户端插件名（与 profiles/<profile>/cordis.patch.yml 中实际条目一致） */
export const DSH_MCP_CLIENT_PLUGIN = '@deepseek-ai/dsh-mcp-client';
/** DSH 条目 id（同一 profile 内唯一） */
export const DSH_MCP_SERVER_ID = 'mcp-harmonic';
/** DSH serverName（决定工具前缀 mcp__harmonic__<tool>） */
export const DSH_MCP_SERVER_NAME = 'harmonic';
/**
 * 单次工具调用超时（毫秒）。DSH 默认 60000；显式写出 60000：
 * 大于等待类工具（A6 playback_wait_for_change）25 秒上限，也覆盖一般长操作；
 * 更长的批量任务（后续 job 化后可轮询 job）可自行调大该值。
 */
export const DSH_TOOL_CALL_TIMEOUT_MS = 60000;

function selectToken(input: AgentApiClientConfigInput, tokenScope: AgentApiTokenChoice): string {
    const token = tokenScope === 'admin' ? input.adminToken : input.controlToken;
    if (!token) {
        throw new Error(`No ${tokenScope} token available`);
    }
    return token;
}

function assertMcpUrl(input: AgentApiClientConfigInput): string {
    if (!input.mcpUrl) {
        throw new Error('MCP URL is not available (service is not running)');
    }
    return input.mcpUrl;
}

/** 通用 MCP 配置 JSON（沿用既有格式：mcpServers.harmonic.url + headers.Authorization） */
export function buildMcpConfigJson(input: AgentApiClientConfigInput, tokenScope: AgentApiTokenChoice = 'control'): string {
    const token = selectToken(input, tokenScope);
    const config = {
        mcpServers: {
            harmonic: {
                url: assertMcpUrl(input),
                headers: {
                    Authorization: `Bearer ${token}`
                }
            }
        }
    };
    return JSON.stringify(config, null, 2);
}

/**
 * DSH 配置 YAML 片段（可直接追加到 profile 的 cordis.patch.yml 条目列表）。
 * 默认使用控制令牌；需要管理曲库/触发分析时才用管理令牌。
 */
export function buildDshConfigYaml(input: AgentApiClientConfigInput, tokenScope: AgentApiTokenChoice = 'control'): string {
    const token = selectToken(input, tokenScope);
    const url = assertMcpUrl(input);
    const tokenLabel = tokenScope === 'admin' ? '管理令牌（权限更高）' : '控制令牌';
    const lines = [
        `# HARMONIC MCP（${tokenLabel}）— 粘贴到 DSH 配置条目列表（如 profiles/<profile>/cordis.patch.yml）；含令牌，请勿提交到公开配置/仓库。`,
        `- id: ${DSH_MCP_SERVER_ID}`,
        `  name: '${DSH_MCP_CLIENT_PLUGIN}'`,
        '  config:',
        `    serverName: ${DSH_MCP_SERVER_NAME}`,
        '    transport: streamable-http',
        `    url: ${url}`,
        '    headers:',
        `      Authorization: 'Bearer ${token}'`,
        `    toolCallTimeoutMs: ${DSH_TOOL_CALL_TIMEOUT_MS}`,
        '    failOnStartupError: false'
    ];
    return `${lines.join('\n')}\n`;
}
