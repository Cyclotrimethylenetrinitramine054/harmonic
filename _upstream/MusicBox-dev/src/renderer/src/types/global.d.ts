/**
 * 全局类型定义
 * 定义 Electron API 和其他全局对象的类型
 */

import type {
    ElectronAudioAPI,
    ElectronCoversAPI,
    ElectronDesktopLyricsAPI,
    ElectronEqualizerPresetsAPI,
    ElectronExtensionsAPI,
    ElectronGlobalShortcutsAPI,
    ElectronLibraryAPI,
    ElectronLyricsAPI,
    ElectronMediaAPI,
    ElectronNetworkDriveAPI,
    ElectronNativeAudioAPI,
    ElectronWindowAPI,
    ElectronBenchmarkAPI
} from '@api/types/electron';
import type {Unsubscribe} from '@api/types/common';
import type {createExtensionAPI} from '@extensions/api';
import type {AppReadyEventDetail} from '@extensions/core/types';

interface ElectronSettingsAPI {
    get<T = unknown>(key: string): Promise<T | null>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    getAll(): Promise<Record<string, unknown>>;
    reset(): Promise<unknown>;
    getMusicFolders(): Promise<string[]>;
    addMusicFolder(folderPath: string): Promise<unknown>;
    removeMusicFolder(folderPath: string): Promise<unknown>;
    getAutoScanSettings(): Promise<unknown>;
    updateAutoScanSettings(settings: unknown): Promise<unknown>;
    updateLastScanTime(timestamp: number): Promise<unknown>;
}

interface ElectronHardwareAccelerationAPI {
    getSettings(): Promise<unknown>;
    updateSettings(settings: unknown): Promise<unknown>;
}

interface ElectronAppAPI {
    restart(): Promise<void>;

    // 打开随包的第三方开源许可声明（THIRD-PARTY-NOTICES.txt）；error 为 'not-found' 表示文件缺失
    openThirdPartyNotices(): Promise<{ success: boolean, error?: string, path?: string }>;
}

/** 内置 Agent / MCP 令牌权限级别（与主进程 agent/contracts.ts 的 AgentTokenScope 对齐） */
type AgentTokenScope = 'control' | 'admin';

/** 令牌轮换宽限状态（与主进程 agent/contracts.ts 的 AgentTokenGraceStatus 对齐；不含旧令牌） */
interface AgentTokenGraceStatus {
    scope: AgentTokenScope;
    rotatedAt: string;
    expiresAt: string;
    remainingSeconds: number;
}

/** 内置 Agent / MCP 接口设置视图（与主进程 agent/contracts.ts 的 AgentApiSettingsView 对齐） */
interface AgentApiSettingsView {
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

/** Agent 操作审计条目（与主进程 agent/contracts.ts 的 AgentAuditEntry 对齐） */
interface AgentAuditEntry {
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

/** 主进程 → 渲染进程的 Agent 桥请求 */
interface AgentBridgeRequest {
    id: string;
    method: string;
    params: unknown;
}

/** 渲染进程 → 主进程的 Agent 桥响应 */
type AgentBridgeResponsePayload =
    | { id: string; ok: true; result: unknown }
    | { id: string; ok: false; error: { code: string; message: string; details?: unknown } };

/**
 * Electron API 类型定义
 */
interface ElectronAPI {
    // 获取Electron版本
    getVersion: () => Promise<string>;

    // 获取当前平台
    getPlatform: () => Promise<string>;

    // 获取应用数据目录
    getUserDataPath: () => Promise<string>;

    // 获取当前的应用目录
    getAppPath: () => Promise<string>;

    // 获取系统临时目录
    getTempPath: () => Promise<string>;

    // 打开应用数据目录
    openUserDataFolder: () => Promise<{ success: boolean, error?: string }>;

    // 获取默认封面缓存路径
    getDefaultCoverCachePath: () => Promise<{ success: boolean, path?: string, error?: string }>;

    // 创建目录（确认目录存在，不存在则创建）
    ensureDirectoryExists: (dirPath: string) => Promise<{ success: boolean, path?: string, error?: string }>;

    // 打开开发工具
    openDevTools: () => Promise<{ success: boolean, error?: string }>;

    // 打开指定目录
    openPath: (path: string) => Promise<{ success: boolean, error?: string }>;

    // 在资源管理器中定位文件
    showItemInFolder: (filePath: string) => Promise<{ success: boolean, error?: string }>;

    // 调试日志开关（写入 <logsDir>/harmonic-YYYY-MM-DD.log）
    debugLog: {
        setEnabled: (enabled: boolean) => Promise<{ success: boolean, enabled: boolean, dir: string }>;
        write: (payload: { level: string, message: string }) => Promise<boolean>;
        getDir: () => Promise<{ success: boolean, dir: string }>;
    };

    // 使用系统默认程序打开外部链接
    openExternal: (url: string) => Promise<{ success: boolean, error?: string }>;

    // 原生音频事件
    onNativeAudioEvent: (eventName: string, callback: (data: unknown) => void) => Unsubscribe;

    // 文件对话框
    // 通用目录选择对话框（返回字符串路径，用于音乐目录扫描等）
    openDirectory: () => Promise<string | null>;

    // 选择多个音乐文件
    openFiles: () => Promise<string[]>;

    // 设置页面专用的目录选择对话框（返回完整对象格式）
    selectFolder: () => Promise<{
        filePaths: string[];
        canceled: boolean;
    }>;

    // 图片文件选择对话框（用于歌单封面）
    openImageFile: () => Promise<string | null>;

    // dialog对象
    dialog: {
        // 通用文件选择对话框
        showOpenDialog: (options) => Promise<{
            canceled: boolean
            filePaths: string[]
            bookmarks?: string[]
        }>;

        // 通用文件打开对话框（用于导入文件）
        openFile: (options) => Promise<{
            success: boolean
            filePaths: string[],
            canceled: boolean
        }>;

        // 通用文件保存对话框（用于导出文件）
        saveFile: (options) => Promise<{
            success: boolean
            filePath: string[],
            canceled: boolean
        }>;
    }

    // 文件系统
    fs?: {
        // nodejs fs
        fs: object;

        // 获取文件信息
        stat: (filePath: string) => Promise<{
            size: number
            mtime: any
            isFile: boolean
            isDirectory: boolean
        }>;

        // 读取文件内容
        readFile: (filePath: string, encoding: string | null) => Promise<string | []>;

        // 写入文件内容
        writeFile: (filePath: string, data: string, encoding: string | null) => Promise<boolean>;
    }

    // nodejs
    os?: object;
    path?: object;

    // WebAudio音频引擎
    audio: ElectronAudioAPI;

    // 原生引擎
    nativeAudio: ElectronNativeAudioAPI;

    // benchmark instrumentation
    benchmark: ElectronBenchmarkAPI;

    // 音乐库
    library: ElectronLibraryAPI;

    globalShortcuts: ElectronGlobalShortcutsAPI;

    // 窗口
    window: ElectronWindowAPI;

    extensions: ElectronExtensionsAPI;

    // 托盘
    tray: {
        create: () => Promise<void>;
        destroy: () => Promise<void>;
        updateSettings: (settings: any) => Promise<void>;
        onQuit: (callback: () => void) => void;
    };

    // 桌面歌词
    desktopLyrics: ElectronDesktopLyricsAPI;
    media: ElectronMediaAPI;
    lyrics: ElectronLyricsAPI;
    covers: ElectronCoversAPI;
    equalizerPresets: ElectronEqualizerPresetsAPI;
    networkDrive: ElectronNetworkDriveAPI;

    // 设置相关
    settings: ElectronSettingsAPI;
    hardwareAcceleration: ElectronHardwareAccelerationAPI;

    // 应用控制
    app: ElectronAppAPI;

    // 内置 Agent / MCP 接口设置（设置页使用）
    agentApi: {
        getSettings: () => Promise<AgentApiSettingsView>;
        updateSettings: (patch: { enabled?: boolean; port?: number }) => Promise<AgentApiSettingsView>;
        rotateToken: (scope: AgentTokenScope, graceSeconds?: number) => Promise<AgentApiSettingsView>;
        getAudit: (limit?: number) => Promise<AgentAuditEntry[]>;
    };

    // 内置 Agent 接口：主进程 ↔ 主窗口渲染进程的请求/响应桥
    agentBridge: {
        onRequest: (callback: (request: AgentBridgeRequest) => void) => Unsubscribe;
        respond: (payload: AgentBridgeResponsePayload) => void;
        notifyReady: () => void;
    };
}

declare global {
    interface DocumentEventMap {
        appReady: CustomEvent<AppReadyEventDetail>;
    }

    interface Window {
        electronAPI: ElectronAPI;
        createExtensionAPI?: typeof createExtensionAPI;
    }
}

export {};
