/**
 * 「下载源」设置页用到的数据结构（渲染端本地定义）。
 *
 * 这些类型与主进程 downloads:* IPC 的返回值一一对应，但**不**依赖主进程的
 * TS 类型文件：两边各自演进时，只要字段保持兼容即可，渲染端不需要跟着改 import。
 */

/** 已安装的下载源插件 */
export interface DownloadSourceInfo {
    /** 插件唯一 id */
    id: string;
    /** 展示名称 */
    name: string;
    /** 平台标识（由插件自报，本项目不内置任何平台映射） */
    platform?: string;
    /** 插件版本号 */
    version?: string;
    /** 是否启用 */
    enabled: boolean;
}

/** 搜索结果里的一条媒体项，原样回传给 resolve() */
export interface DownloadMediaItem {
    /** 平台内的歌曲 id（若插件提供） */
    id?: string;
    /** 歌曲标题 */
    title?: string;
    /** 歌手 */
    artist?: string;
    /** 专辑 */
    album?: string;
    /** 时长（秒） */
    duration?: number;
    /** 封面地址（列表暂不展示，保留给后续） */
    cover?: string;
    /** 平台标识（若插件提供） */
    platform?: string;

    /** 允许插件附带额外字段，resolve 时原样透传 */
    [key: string]: unknown;
}

/** 通用「成功 / 失败 + 文案」结果 */
export interface DownloadResultBase {
    success: boolean;
    error?: string;
}

/** list() */
export interface DownloadSourcesListResult extends DownloadResultBase {
    sources?: DownloadSourceInfo[];
}

/** install() / remove() / setEnabled() */
export type DownloadMutationResult = DownloadResultBase;

/** search() */
export interface DownloadSearchResult extends DownloadResultBase {
    /** true 表示已经到最后一页 */
    isEnd?: boolean;
    data?: DownloadMediaItem[];
}

/** resolve() */
export interface DownloadResolveResult extends DownloadResultBase {
    /** 直链地址 */
    url?: string;
    /** 下载直链需要携带的请求头 */
    headers?: Record<string, string>;
}

/** probeMedia()：解析直链 + 响应头探测 */
export interface DownloadProbeResult extends DownloadResolveResult {
    /** 文件大小（字节） */
    size?: number;
    /** 响应头 Content-Type */
    contentType?: string;
}

/** save() */
export interface DownloadSaveResult extends DownloadResultBase {
    /** 落盘后的完整路径 */
    filePath?: string;
}

/** getDefaultDir() / setDefaultDir() */
export interface DownloadDirectoryResult extends DownloadResultBase {
    dir?: string;
}
