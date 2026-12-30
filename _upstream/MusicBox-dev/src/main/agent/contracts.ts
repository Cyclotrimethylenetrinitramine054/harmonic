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
import type {AgentJobService} from './AgentJobService';

/** 令牌权限级别：control = 查询 + 播放控制；admin = 全部（含添加曲目/目录、触发分析）。 */
export type AgentTokenScope = 'control' | 'admin';

/** 发往渲染进程用于设置播放队列的最小曲目对象（与渲染层 Track 兼容的超集） */
export interface PlaybackTrack {
    fileId?: string;
    /** 稳定内容 ID（`sha256:<hex>`，仅当曲库条目已计算时携带；与 fileId/filePath 并存） */
    contentId?: string;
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
    /** 可选：外部注入的作业表（AgentApiController 共享；缺省由 AgentLibraryService 自建） */
    jobService?: AgentJobService;
    /** 可选：analysis 作业轮询 AnalysisController.status 的间隔（毫秒，默认 100；测试可调小） */
    analysisPollIntervalMs?: number;
}

/** 长任务（C1）状态：queued → running → completed/failed/canceled；取消请求尚未生效时为 canceling。 */
export type AgentJobStatus = 'queued' | 'running' | 'canceling' | 'completed' | 'failed' | 'canceled';

/** 长任务进度计数（添加类任务按文件/item 统计；analysis 任务额外给出分析统计，processed 暂不逐首跟踪）。 */
export interface AgentJobProgress {
    processed: number;
    total: number;
    added: number;
    existing: number;
    failed: number;
    skipped?: number | null;
    discovered?: number | null;
    pending?: number | null;
}

/** 长任务失败/拒绝的结构化错误（写入 job 快照，供 job_status 查询）。 */
export interface AgentJobError {
    code: string;
    message: string;
    details?: unknown;
}

/** job_status / job_cancel 以及 wait:false / waitMs 超时返回的任务快照。 */
export interface AgentJobSnapshot {
    jobId: string;
    tool: string;
    status: AgentJobStatus;
    phase: string;
    progress: AgentJobProgress;
    /** ISO 时间戳 */
    startedAt: string;
    /** ISO 时间戳，仅终态（completed/failed/canceled）存在 */
    finishedAt?: string;
    cancelRequested: boolean;
    /** 取消请求说明（如「已请求取消：当前批次结束后停止」） */
    cancelNote?: string;
    /** 任务终态时的结果（与对应入口工具的旧返回结构一致，不含 jobId） */
    result?: unknown;
    error?: AgentJobError;
}

/** 三个长任务入口工具（library_add_tracks / library_add_folder / analysis_run）共用的可选等待参数。 */
export interface AgentJobWaitOptions {
    /** 是否同步等待任务完成（默认 true；wait:false 立即返回任务快照）。 */
    wait?: boolean;
    /** 同步等待上限（毫秒，0..600000）；到期未完成返回运行中任务快照而不是抛超时。 */
    waitMs?: number;
}

/** 两枚令牌：control（查询 + 播放控制）与 admin（全部工具）。 */
export interface AgentApiTokens {
    control: string;
    admin: string;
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
