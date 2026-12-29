/**
 * Agent API 跨模块契约（P0 冻结）。
 *
 * 该文件只有类型声明，不引入 Electron 运行时依赖，渲染端/纯 Node 测试都只按这里约定对接。
 */

import type {LibraryCacheManager} from '../services/library/LibraryCacheManager';
import type {SimilarityService} from '../services/radio/SimilarityService';
import type {LibraryController} from '../controllers/LibraryController';
import type {SettingsController} from '../controllers/SettingsController';
import type {AnalysisController} from '../controllers/AnalysisController';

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

/** 持久化配置 `agent-api-settings.json` 的结构 */
export interface AgentApiSettingsRecord {
    version: 1;
    enabled: boolean;
    port: number;
    token: string;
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
    token: string;
    error?: string;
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

