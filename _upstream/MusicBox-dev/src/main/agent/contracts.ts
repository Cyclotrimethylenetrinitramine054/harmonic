/**
 * Agent API 跨模块契约（P0 扩展版，2026-12-30）。
 *
 * 该文件只有类型声明，不引入 Electron 运行时依赖，渲染端/纯 Node 测试都只按这里约定对接。
 */

import type {LibraryCacheManager} from '../services/library/LibraryCacheManager';
import type {SimilarityService} from '../services/radio/SimilarityService';
import type {LibraryController} from '../controllers/LibraryController';
import type {SettingsController} from '../controllers/SettingsController';
import type {AnalysisController} from '../controllers/AnalysisController';

/** 令牌权限级别：control = 查询 + 播放控制；admin = 全部（含添加曲目/目录、触发分析）。 */
export type AgentTokenScope = 'control' | 'admin';

/** 发往渲染进程用于设置播放队列的最小曲目对象（与渲染层 Track 兼容的超集） */
export interface PlaybackTrack {
    fileId?: string;
    filePath: string;
    fileName?: string;
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    year?: number | string;
    genre?: string | string[];
}

/** 工具 `playlist_play` 的输入（校验后） */
export interface PlaylistPlayInput {
    playlist?: string | {id?: string; name?: string};
    tracks?: string[];
}

export interface PlaylistPlayResolved {
    /** 解析后的曲目（顺序保持传入的顺序 / 歌单 trackIds 顺序） */
    tracks: PlaybackTrack[];
    /** 仅 playlist 输入时：歌单中已失效、被跳过的 trackId */
    missingTrackIds: string[];
}

export interface LibraryStats {
    totalTracks: number;
    analyzedTracks: number;
    radio: {
        ready: boolean;
        count: number;
        model?: string;
        generatedAt?: string;
        error?: string;
    };
}

export interface AgentLibraryServiceDeps {
    libraryCacheManager: LibraryCacheManager;
    similarity: SimilarityService;
    libraryController: LibraryController;
    settingsController: SettingsController;
    analysisController: AnalysisController;
    /** 主进程 userData 目录（`<userData>/music-folders-settings.json` 所在目录） */
    userDataDir: string;
}

/** 两枚令牌：control（查询 + 播放控制）与 admin（全部工具）。 */
export interface AgentApiTokens {
    control: string;
    admin: string;
}

/**
 * 单个权限级别令牌轮换后的宽限记录（仅存于配置文件，不写入日志/审计/发现文件）。
 * 宽限期内旧令牌仍可认证，到期后严格 401。
 */
export interface AgentTokenGraceRecord {
    /** 被替换的旧令牌（仅持久化在 agent-api-settings.json） */
    token: string;
    /** 轮换发生时间（ISO） */
    rotatedAt: string;
    /** 旧令牌失效时间（ISO） */
    expiresAt: string;
}

/** 两枚令牌各自的宽限记录（可选；仅对应 scope 在宽限期内时存在）。 */
export interface AgentTokenGraceMap {
    control?: AgentTokenGraceRecord;
    admin?: AgentTokenGraceRecord;
}

/** 设置页展示的宽限状态（绝不含旧令牌本身）。 */
export interface AgentTokenGraceStatus {
    scope: AgentTokenScope;
    rotatedAt: string;
    expiresAt: string;
    /** 距失效的剩余秒数（向上取整，>= 0） */
    remainingSeconds: number;
}

/**
 * 持久化配置 `agent-api-settings.json` 的结构（version 2）。
 * 旧 version 1（单个 `token`）在 `AgentSettingsStore.load()` 中迁移：
 * 旧令牌沿用为 admin，另生成一枚新的 control 令牌。
 */
export interface AgentApiSettingsRecord {
    version: 2;
    enabled: boolean;
    port: number;
    tokens: AgentApiTokens;
    /** 可选（v2 向后兼容）：轮换宽限记录；没有宽限期时不写入该字段 */
    grace?: AgentTokenGraceMap;
    createdAt: string;
    updatedAt: string;
}

/** 设置页 IPC 返回的完整视图（含令牌，仅主页面渲染进程可取） */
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
    tokenGrace: AgentTokenGraceStatus[];
    /** 审计日志文件路径（<userData>/agent-audit.jsonl） */
    auditFile: string;
    error?: string;
}

/** 操作审计条目（写入 <userData>/agent-audit.jsonl，同时用于设置页“最近操作”展示）。 */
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
    /** 脱敏后的参数摘要（去掉令牌类字段、长文本截断、绝对路径变文件名） */
    args?: unknown;
    /** 写操作的执行前摘要（播放类：当前曲目/模式/队列长度等；能取到才有） */
    before?: unknown;
    /** 执行后摘要（播放类：状态摘要；添加类：计数；其它：截断 JSON） */
    result?: unknown;
}

/** 主进程 → 渲染进程桥接请求的选项 */
export interface AgentBridgeRequestOptions {
    /** 默认 15000ms；电台重排等可单独放宽 */
    timeoutMs?: number;
}

/** 桥接响应体（渲染 → 主） */
export type AgentBridgeResponse =
    | {id: string; ok: true; result: unknown}
    | {id: string; ok: false; error: {code: string; message: string; details?: unknown}};
