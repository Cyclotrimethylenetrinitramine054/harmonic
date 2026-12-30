/**
 * Agent API 跨模块契约（P0 扩展版，2026-12-30；P1 曲库写与记忆扩展 2026-12-30）。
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

// ── P1 曲库写与记忆（B1/B2）─────────────────────────────────────────────

/** 7 字段曲目摘要（与 library_get_playlist.tracks / library_search_tracks 既有口径一致） */
export interface TrackSummary {
    fileId: string;
    /** 稳定内容 ID（sha256:<64 hex>）；尚未计算时为 null */
    contentId: string | null;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
}

/** 歌单引用：字符串（id / 精确名称 / 唯一大小写不敏感名称）或对象（id/name 恰好一个） */
export type PlaylistReference = string | {id?: string; name?: string};

/** 写操作返回的歌单摘要 */
export interface PlaylistWriteSummary {
    id: string;
    name: string;
    description: string;
    trackCount: number;
    createdAt: number;
    updatedAt: number;
}

export interface LibraryCreatePlaylistResult {
    playlist: PlaylistWriteSummary;
}

export interface PlaylistTrackSkip {
    fileId: string;
    filePath: string;
    title: string;
    reason: 'already_in_playlist' | 'not_in_playlist';
}

export interface LibraryAddToPlaylistResult {
    playlist: PlaylistWriteSummary;
    added: TrackSummary[];
    skipped: PlaylistTrackSkip[];
    changed: boolean;
}

export interface LibraryRemoveFromPlaylistResult {
    playlist: PlaylistWriteSummary;
    removed: TrackSummary[];
    skipped: PlaylistTrackSkip[];
    changed: boolean;
}

export interface LibraryRenamePlaylistResult {
    playlist: PlaylistWriteSummary;
    changed: boolean;
}

/** 标签值来源：manual = LabelOverrideService 手动覆盖；analyzed = 分析快照；none = 无 */
export type TrackTagSource = 'manual' | 'analyzed' | 'none';

/** 单曲标签的 8 个字段（与 library_search_tracks 的 tags 口径一致） */
export interface TrackTagValues {
    style: string | null;
    mood: string | null;
    tempo: number | null;
    keyIndex: number | null;
    keyName: string | null;
    keyMode: string | null;
    valence: number | null;
    arousal: number | null;
}

export interface TrackTagSources {
    style: TrackTagSource;
    mood: TrackTagSource;
    tempo: TrackTagSource;
    keyIndex: TrackTagSource;
    keyName: TrackTagSource;
    keyMode: TrackTagSource;
    valence: TrackTagSource;
    arousal: TrackTagSource;
}

/** 单曲完整元数据（全部来自 LibraryCacheManager 的缓存字段，缺失值以 null/空串/0 表示） */
export interface TrackDetailMetadata {
    fileId: string;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    albumArtist: string;
    genre: string;
    year: number | string | null;
    track: number | null;
    disc: number | null;
    duration: number;
    bitrate: number | null;
    sampleRate: number | null;
    format: string;
    fileSize: number;
    lastModified: number | null;
    addedAt: number | null;
    hasCover: boolean;
}

/** 主进程可独立给出的单曲详情（封面/歌词需经桥由渲染端补充） */
export interface TrackDetailBase {
    track: TrackDetailMetadata;
    analyzed: boolean;
    tags: TrackTagValues | null;
    tagSource: TrackTagSource;
    tagSources: TrackTagSources;
}

export interface TrackCoverInfo {
    /** manual = 手动指定；embedded = 音频内嵌；local = 本地封面缓存；network = 网络封面源 */
    source: 'manual' | 'embedded' | 'local' | 'network';
    /** 渲染端 CoverResult.type：embedded / local-file / blob / url（无则 null） */
    type: string | null;
    filePath: string | null;
    /** 仅保留 http(s):// 或 file:// 的可服务 URL；blob:/data: 一律丢弃 */
    url: string | null;
    format: string | null;
    mimeType: string | null;
    size: number | null;
}

export type TrackLyricsFormat = 'lrc' | 'ttml' | 'plain';

export interface TrackLyricsInfo {
    /** 实际来源：embedded / local / network-ttml / network-lrc 等（来自歌词查找服务） */
    source: string;
    format: TrackLyricsFormat;
    /** 截断后的歌词原文（最多 MAX_TRACK_LYRICS_CHARS 字符） */
    content: string;
    /** 截断前的原文总长度 */
    totalLength: number;
    truncated: boolean;
}

export interface TrackDetailResult extends TrackDetailBase {
    cover: TrackCoverInfo | null;
    lyrics: TrackLyricsInfo | null;
}

/** 收藏曲目条目：在曲库则返回完整 TrackSummary 字段，否则给基础信息并标 inLibrary:false */
export interface FavoriteTrackItem {
    fileId: string | null;
    contentId: string | null;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    inLibrary: boolean;
}

export interface LibraryFavoritesResult {
    total: number;
    limit: number;
    items: FavoriteTrackItem[];
}

/** 最近播放条目：在曲库时以曲库元数据为准，不在曲库时保留历史记录中的基础信息 */
export interface RecentTrackItem {
    fileId: string | null;
    contentId: string | null;
    filePath: string;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    playTime: number | null;
    inLibrary: boolean;
}

export interface LibraryRecentResult {
    total: number;
    limit: number;
    items: RecentTrackItem[];
}

export interface LibrarySetFavoriteResult {
    favorite: boolean;
    count: number;
    track: TrackSummary;
}

/** 渲染端 library.getTrackAssets 请求中的曲目定位信息 */
export interface TrackAssetsRequestTrack {
    fileId: string;
    filePath: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
}
