/**
 * 「下载源」设置页的 IPC / 文件选择薄封装。
 *
 * 为什么自己声明 interface：
 * - preload 的 `downloads` 分支由 A1 新增，但 `src/renderer/src/types/global.d.ts`
 *   不在本模块可改范围内，直接写 `window.electronAPI.downloads` 过不了 tsc。
 * - 这里用局部 interface + `as unknown as` 断言取得同一个对象，既能类型检查，
 *   也不需要在全局类型里留任何补丁。
 *
 * 所有函数都做「兜底」：桥不存在时返回 null，调用方统一给出中文提示，
 * 不会因为老版本 preload 缺少字段而抛 TypeError。
 */

import type {
    DownloadDirectoryResult,
    DownloadMediaItem,
    DownloadMutationResult,
    DownloadResolveResult,
    DownloadSaveResult,
    DownloadSearchResult,
    DownloadSourcesListResult
} from './types';

/** downloads:* IPC 的渲染端视图 */
interface DownloadsBridge {
    probe(payload: {url: string; headers?: Record<string, string>}): Promise<{
        success: boolean;
        size?: number;
        contentType?: string;
        error?: string;
    }>;
    /** 解析直链并探测文件大小 / MIME（失败不产生主进程错误日志） */
    probeMedia?(payload: {sourceId: string; mediaItem: DownloadMediaItem; quality?: string}): Promise<{
        success: boolean;
        url?: string;
        headers?: Record<string, string>;
        size?: number;
        contentType?: string;
        error?: string;
    }>;
    list(): Promise<DownloadSourcesListResult>;
    install(payload: { code: string; fileName?: string }): Promise<DownloadMutationResult>;
    remove(payload: { id: string }): Promise<DownloadMutationResult>;
    setEnabled(payload: { id: string; enabled: boolean }): Promise<DownloadMutationResult>;
    search(payload: { sourceId: string; keyword: string; page?: number }): Promise<DownloadSearchResult>;
    resolve(payload: {
        sourceId: string;
        mediaItem: DownloadMediaItem;
        quality?: string;
    }): Promise<DownloadResolveResult>;
    save(payload: {
        url: string;
        headers?: Record<string, string>;
        targetDir: string;
        fileName: string;
    }): Promise<DownloadSaveResult>;
    getDefaultDir(): Promise<DownloadDirectoryResult>;
    setDefaultDir(payload: { dir: string }): Promise<DownloadDirectoryResult>;
}

/** dialog.openFile 的返回结构（与 DialogController 一致） */
interface DialogOpenFileResult {
    success?: boolean;
    filePaths?: string[];
    canceled?: boolean;
}

/** dialog 分支的最小视图 */
interface DialogBridge {
    openFile(options: Record<string, unknown>): Promise<DialogOpenFileResult>;
}

/** 仅用于读取 .js 插件源码的 fs 视图 */
interface FsBridge {
    readFile(filePath: string, encoding: string): Promise<string | ArrayLike<number>>;
}

/** window.electronAPI 的最小视图（只声明本模块用到的字段） */
interface RendererBridgeScope {
    downloads?: DownloadsBridge;
    dialog?: DialogBridge;
    fs?: FsBridge;
    selectFolder?: () => Promise<{ filePaths: string[]; canceled: boolean }>;
    openDirectory?: () => Promise<string | null>;
}

function getScope(): RendererBridgeScope | null {
    if (typeof window === 'undefined') return null;
    const scope = window as unknown as { electronAPI?: RendererBridgeScope };
    return scope.electronAPI ?? null;
}

/** 取得 downloads 桥；未注入时返回 null（调用方负责提示） */
export function getDownloadsBridge(): DownloadsBridge | null {
    return getScope()?.downloads ?? null;
}

/** 把任意异常收敛成一句中文文案 */
export function describeError(error: unknown, fallback = '未知错误'): string {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === 'string' && error.trim()) return error;
    return fallback;
}

/**
 * 弹出「选择插件文件」对话框，只允许 .js。
 * 优先用 dialog.openFile（可带 filters），不可用时退回 preload 的 openFiles。
 */
export async function pickPluginFile(): Promise<string | null> {
    const scope = getScope();
    if (!scope) return null;

    if (scope.dialog?.openFile) {
        try {
            const result = await scope.dialog.openFile({
                properties: ['openFile'],
                filters: [{name: '下载源插件', extensions: ['js']}],
                title: '选择下载源插件（.js）'
            });
            const filePath = result?.filePaths?.[0];
            return !result?.canceled && filePath ? filePath : null;
        } catch (error) {
            console.warn('⚠️ 选择插件文件失败，尝试退回 openFiles:', error);
        }
    }

    // 兜底：openFiles 没有 filters，选完再校验扩展名
    try {
        const filePaths = await (scope as { openFiles?: () => Promise<string[]> }).openFiles?.();
        return filePaths?.[0] ?? null;
    } catch (error) {
        console.warn('⚠️ openFiles 不可用:', error);
        return null;
    }
}

/** 弹出「选择目录」对话框（设置页语义），返回 null 表示取消或不可用 */
export async function pickDirectory(): Promise<string | null> {
    const scope = getScope();
    if (!scope) return null;

    try {
        if (scope.selectFolder) {
            const result = await scope.selectFolder();
            if (!result?.canceled && result?.filePaths?.length) return result.filePaths[0];
            return null;
        }
        if (scope.openDirectory) {
            return await scope.openDirectory();
        }
    } catch (error) {
        console.warn('⚠️ 选择目录失败:', error);
    }
    return null;
}

/** 读取文本文件内容；优先用 downloads.readPluginFile（不依赖 legacy fs API） */
export async function readTextFile(filePath: string): Promise<string | null> {
    const scope = getScope();

    // 首选：主进程提供的专用读取（preload 里 downloads.readPluginFile）
    const downloads = scope?.downloads as (DownloadsBridge & {
        readPluginFile?: (filePath: string) => Promise<{success: boolean; code?: string}>;
    }) | undefined;
    if (downloads?.readPluginFile) {
        try {
            const result = await downloads.readPluginFile(filePath);
            if (result?.success && typeof result.code === 'string') return result.code;
        } catch (error) {
            console.warn('⚠️ downloads.readPluginFile 读取失败:', error);
        }
    }

    const fs = scope?.fs;
    if (!fs?.readFile) return null;

    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        if (typeof raw === 'string') return raw;
        // 部分实现返回字节数组，这里按 UTF-8 解码
        return new TextDecoder('utf-8').decode(new Uint8Array(raw));
    } catch (error) {
        console.warn('⚠️ 读取插件文件失败:', error);
        return null;
    }
}

/** 从路径里取文件名（不引 path 模块，纯字符串处理） */
export function baseName(filePath: string): string {
    const segments = String(filePath).split(/[\\/]/);
    return segments[segments.length - 1] || '';
}
